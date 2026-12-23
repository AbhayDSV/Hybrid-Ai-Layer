"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createAssistant } = require("../../src/assistant/assistant.service");

const identity = Object.freeze({
  tenantId: "tenant-a",
  actorId: "user-a",
  email: "a@example.com",
  role: "user",
  authenticated: true,
  permissions: Object.freeze(["chat:use", "documents:read", "zoho:mail:read"])
});

process.env.MCP_ENABLED = "true";
process.env.CLOUD_FALLBACK_ENABLED = "true";
process.env.ZOHO_CLOUD_FALLBACK_ENABLED = "true";
process.env.BEDROCK_MODEL_ID = "test-model";

const RAG_EVIDENCE = {
  hasEvidence: true,
  evidenceCount: 1,
  context: "{}",
  citations: [{ source_id: "S1" }]
};

function setup({
  decision,
  rag = { hasEvidence: false },
  orchestrateResults = {},
  connection = { connectionId: "c1" },
  agentResults = [],
  sessionError = null,
  callResult = { structuredContent: { status: "success" } }
}) {
  const logs = [];
  const orchestrateCalls = [];
  const agentCalls = [];
  const pending = new Map();
  const toolCalls = [];

  const assistant = createAssistant({
    connectionStore: { getForIdentity: async () => connection },
    zohoService: { connectForIdentity: async () => ({}) },
    queryLogs: { record: async entry => { logs.push(entry); } },
    pendingActions: {
      create: async action => {
        const stored = { ...action, arguments: action.args, actionId: "11111111-1111-4111-8111-111111111111", status: "pending", expiresAt: new Date() };
        pending.set(stored.actionId, stored);
        return stored;
      },
      claim: async ({ actionId, actorId, status }) => {
        const action = pending.get(actionId);
        if (!action || action.actorId !== actorId || action.status !== "pending") return null;
        action.status = status;
        return action;
      },
      finish: async (actionId, update) => Object.assign(pending.get(actionId), update)
    },
    saveAuditEvent: async () => {},
    routeQuestion: async () => decision,
    prepareRagContext: async () => rag,
    orchestrate: async (query, requestId, options) => {
      orchestrateCalls.push(options);
      return orchestrateResults[options.mode] || {
        success: true,
        answer: `${options.mode} answer`,
        provider: "ollama",
        model: "llama",
        escalated: false,
        citations: [],
        attempts: [{ provider: "ollama", status: "accepted" }]
      };
    },
    openSession: async () => {
      if (sessionError) throw new Error(sessionError);
      return {
        close: async () => {},
        call: async (name, args) => {
          toolCalls.push({ name, args });
          return callResult;
        }
      };
    },
    chat: { local: "local-chat", cloud: "cloud-chat" },
    runToolAgent: async ({ chat, onToolCall }) => {
      agentCalls.push(chat);
      const next = agentResults.shift();
      if (next instanceof Error) throw next;
      (next.tools || []).forEach(onToolCall);
      return next;
    }
  });

  return {
    logs,
    orchestrateCalls,
    agentCalls,
    toolCalls,
    pending,
    ask: query => assistant.ask({ identity, query, requestId: "req-1" }),
    decide: (actionId, decisionName, who = identity) =>
      assistant.decideAction({ identity: who, actionId, decision: decisionName, requestId: "req-2" })
  };
}

const ZOHO = { route: "zoho", source: "rules", reason: "ZOHO_KEYWORDS" };

test("APP-A1: general questions use the general route and are logged", async () => {
  const ctx = setup({ decision: { route: "general", source: "local-model", reason: "world" } });

  const response = await ctx.ask("Who won the 2023 cricket world cup?");

  assert.equal(response.route, "general");
  assert.equal(response.provider, "ollama");
  assert.equal(ctx.logs.length, 1);
  assert.equal(ctx.logs[0].route, "general");
  assert.equal(ctx.logs[0].finalProvider, "ollama");
  assert.equal(ctx.logs[0].questionPreview, null);
});

test("APP-A2: company questions with evidence use RAG and may escalate", async () => {
  const ctx = setup({ decision: { route: "rag", source: "local-model" }, rag: RAG_EVIDENCE });

  const response = await ctx.ask("What is my leave policy?");

  assert.equal(response.route, "rag");
  assert.equal(ctx.orchestrateCalls[0].mode, "rag");
  assert.equal(ctx.orchestrateCalls[0].allowCloud, true);
});

test("APP-A3: company questions without evidence never reach a model", async () => {
  const ctx = setup({ decision: { route: "rag", source: "local-model" } });

  const response = await ctx.ask("What is my leave policy?");

  assert.equal(response.success, false);
  assert.equal(response.route, "rag");
  assert.equal(ctx.orchestrateCalls.length, 0);
});

test("APP-A4: undecided questions try local RAG, then fall back to general", async () => {
  const ctx = setup({
    decision: { route: null, source: "fallback" },
    rag: RAG_EVIDENCE,
    orchestrateResults: {
      rag: { success: false, provider: "none", attempts: [{ provider: "ollama", status: "insufficient" }] }
    }
  });

  const response = await ctx.ask("Who won the 2023 cricket world cup?");

  assert.equal(ctx.orchestrateCalls[0].allowCloud, false);
  assert.equal(ctx.orchestrateCalls[1].mode, "general");
  assert.equal(response.route, "general");
  assert.deepEqual(ctx.logs[0].routesTried, ["rag", "general"]);
});

test("APP-A5: Zoho questions are answered locally and tools are logged", async () => {
  const ctx = setup({
    decision: ZOHO,
    agentResults: [{
      status: "answered",
      answer: "You have 2 open deals.",
      model: "llama",
      calls: [{ tool: "ZohoCRM_getRecords", app: "CRM" }],
      tools: [{ name: "ZohoCRM_getRecords", app: "CRM", readOnly: true, outcome: "success", latencyMs: 5 }]
    }]
  });

  const response = await ctx.ask("show my open deals in crm");

  assert.equal(response.route, "zoho");
  assert.equal(response.provider, "ollama");
  assert.equal(response.escalated, false);
  assert.equal(response.citations[0].tool, "ZohoCRM_getRecords");
  assert.deepEqual(ctx.agentCalls, ["local-chat"]);
  assert.equal(ctx.logs[0].tools[0].name, "ZohoCRM_getRecords");
});

test("APP-A6: Zoho tasks escalate to Bedrock when the local model fails", async () => {
  const ctx = setup({
    decision: ZOHO,
    agentResults: [
      { status: "failed", reason: "INVALID_TOOL_CHOICE" },
      { status: "answered", answer: "Done", model: "nova", calls: [] }
    ]
  });

  const response = await ctx.ask("summarize my tickets");

  assert.deepEqual(ctx.agentCalls, ["local-chat", "cloud-chat"]);
  assert.equal(response.provider, "amazon-bedrock");
  assert.equal(response.escalated, true);
  assert.equal(ctx.logs[0].fallbackReason, "INVALID_TOOL_CHOICE");
  assert.equal(ctx.logs[0].attempts.length, 2);
});

test("APP-A7: missing or expired Zoho connections ask the user to connect", async () => {
  const missing = setup({ decision: ZOHO, connection: null });
  assert.equal((await missing.ask("show my inbox")).action, "connect_zoho");

  const expired = setup({ decision: ZOHO, sessionError: "MCP_TOKEN_EXPIRED_RECONNECT_REQUIRED" });
  const response = await expired.ask("show my inbox");

  assert.equal(response.action, "connect_zoho");
  assert.equal(expired.logs[0].errorCode, "MCP_TOKEN_EXPIRED_RECONNECT_REQUIRED");
});

test("APP-A8: data-changing tools wait for the same user's confirmation", async () => {
  const ctx = setup({
    decision: ZOHO,
    agentResults: [{
      status: "needs_confirmation",
      tool: "ZohoMail_sendEmail",
      app: "Mail",
      arguments: { to: "bob@example.com" },
      model: "llama",
      calls: []
    }]
  });

  const response = await ctx.ask("email bob");
  const actionId = response.pending_action.action_id;

  assert.equal(response.pending_action.tool, "ZohoMail_sendEmail");
  assert.equal(ctx.toolCalls.length, 0);

  // Another user cannot confirm it.
  await assert.rejects(
    ctx.decide(actionId, "confirm", { ...identity, actorId: "user-b" }),
    /ACTION_NOT_FOUND/
  );

  const confirmed = await ctx.decide(actionId, "confirm");

  assert.equal(confirmed.success, true);
  assert.deepEqual(ctx.toolCalls, [{ name: "ZohoMail_sendEmail", args: { to: "bob@example.com" } }]);
  assert.equal(ctx.logs.at(-1).confirmation, "confirmed");
  assert.equal(ctx.logs.at(-1).tools[0].readOnly, false);

  // It cannot run twice.
  await assert.rejects(ctx.decide(actionId, "confirm"), /ACTION_NOT_FOUND/);
});

test("APP-A9: cancelled actions never run", async () => {
  const ctx = setup({
    decision: ZOHO,
    agentResults: [{ status: "needs_confirmation", tool: "ZohoMail_deleteEmail", app: "Mail", arguments: {}, calls: [] }]
  });

  const response = await ctx.ask("delete that email");
  const cancelled = await ctx.decide(response.pending_action.action_id, "cancel");

  assert.match(cancelled.answer, /Cancelled/);
  assert.equal(ctx.toolCalls.length, 0);
  assert.equal(ctx.logs.at(-1).confirmation, "cancelled");
});

test("APP-A10: query log failures fail the request", async () => {
  const assistant = createAssistant({
    connectionStore: { getForIdentity: async () => null },
    zohoService: { connectForIdentity: async () => ({}) },
    queryLogs: { record: async () => { throw new Error("AUDIT_WRITE_FAILED"); } },
    pendingActions: { create: async () => ({}) },
    saveAuditEvent: async () => {},
    routeQuestion: async () => ({ route: "general", source: "rules" }),
    orchestrate: async () => ({ success: true, provider: "ollama", attempts: [] })
  });

  await assert.rejects(
    assistant.ask({ identity, query: "hi", requestId: "req-3" }),
    /AUDIT_WRITE_FAILED/
  );
});

test("APP-A11: missing Zoho apps are reported without escalating", async () => {
  const ctx = setup({
    decision: ZOHO,
    agentResults: [{ status: "app_unavailable", apps: ["CRM"], availableApps: ["Mail"], calls: [] }]
  });

  const response = await ctx.ask("Show my open deals in CRM");

  assert.equal(response.success, false);
  assert.match(response.answer, /Zoho CRM is not connected/);
  assert.deepEqual(ctx.agentCalls, ["local-chat"]);
  assert.equal(ctx.logs[0].errorCode, "ZOHO_APP_NOT_ENABLED");
});
