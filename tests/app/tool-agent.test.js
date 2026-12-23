"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { runToolAgent, shortlistTools } = require("../../src/assistant/tool-agent");
const {
  fillRequiredDefaults,
  missingRequired,
  describeArguments,
  resultText,
  isReadOnly,
  appOf
} = require("../../src/assistant/zoho-tools");

const LIST_SCHEMA = {
  type: "object",
  required: ["path_variables", "query_params"],
  properties: {
    path_variables: {
      type: "object",
      required: ["accountId"],
      properties: { accountId: { type: "string" } }
    },
    query_params: {
      type: "object",
      required: ["fields"],
      properties: {
        fields: { type: "string", default: "subject,fromAddress" },
        limit: { type: "integer", default: 10 }
      }
    }
  }
};

const TOOLS = [
  { name: "ZohoMail_listEmails", app: "Mail", description: "List emails in the mailbox", inputSchema: LIST_SCHEMA, readOnly: true },
  { name: "ZohoMail_sendEmail", app: "Mail", description: "Send an email", inputSchema: { type: "object", required: ["to"], properties: { to: { type: "string" } } }, readOnly: false },
  { name: "ZohoCRM_getRecords", app: "CRM", description: "Get records from a CRM module such as Leads or Deals", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "ZohoDesk_listTickets", app: "Desk", description: "List support tickets", inputSchema: { type: "object", properties: {} }, readOnly: true }
];

function fakeSession({ results = {} } = {}) {
  const calls = [];

  return {
    calls,
    tools: async () => TOOLS,
    prepareArguments: async (tool, args) => {
      const filled = fillRequiredDefaults(tool.inputSchema, args);
      if (tool.app === "Mail" && tool.inputSchema.properties.path_variables) {
        filled.path_variables = { ...(filled.path_variables || {}), accountId: "22" };
      }
      return filled;
    },
    call: async (name, args) => {
      calls.push({ name, args });
      return results[name] || { structuredContent: { data: { status: { code: 200 }, data: [{ subject: "Hi" }] }, headers: { a: "b" } } };
    }
  };
}

// Scripted model: returns queued responses in order.
function scriptedChat(responses) {
  const seen = [];
  return {
    seen,
    chat: async request => {
      seen.push(request);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return { json: next, provider: "ollama", model: "test-model" };
    }
  };
}

test("APP-T1: shortlist ranks tools from the right Zoho app", () => {
  assert.equal(shortlistTools("show my open deals in crm", TOOLS)[0].name, "ZohoCRM_getRecords");
  assert.equal(shortlistTools("any new support tickets", TOOLS)[0].name, "ZohoDesk_listTickets");
  assert.equal(shortlistTools("send an email to bob", TOOLS)[0].name, "ZohoMail_sendEmail");
});

test("APP-T2: read-only tools run and the model answers from the result", async () => {
  const session = fakeSession();
  const tools = [];
  const model = scriptedChat([
    { action: "call_tool", tool: "ZohoMail_listEmails" },
    { arguments: { query_params: { limit: 5 } } },
    { action: "answer", answer: "Your latest email is Hi.", sufficient: true }
  ]);

  const result = await runToolAgent({
    query: "my last 5 emails",
    session,
    chat: model.chat,
    onToolCall: entry => tools.push(entry)
  });

  assert.equal(result.status, "answered");
  assert.equal(result.answer, "Your latest email is Hi.");
  assert.deepEqual(session.calls[0].args, {
    query_params: { limit: 5, fields: "subject,fromAddress" },
    path_variables: { accountId: "22" }
  });
  assert.equal(tools[0].outcome, "success");

  // Tool results are passed back without HTTP headers.
  assert.ok(!model.seen[2].messages.at(-1).content.includes("headers"));
});

test("APP-T3: tools that change data stop for confirmation and never run", async () => {
  const session = fakeSession();
  const model = scriptedChat([
    { action: "call_tool", tool: "ZohoMail_sendEmail", reason: "user asked" },
    { arguments: { to: "bob@example.com" } }
  ]);

  const result = await runToolAgent({ query: "send an email to bob", session, chat: model.chat });

  assert.equal(result.status, "needs_confirmation");
  assert.equal(result.tool, "ZohoMail_sendEmail");
  assert.deepEqual(result.arguments, { to: "bob@example.com" });
  assert.equal(session.calls.length, 0);
});

test("APP-T4: unknown tools and missing required arguments fail safely", async () => {
  const unknown = await runToolAgent({
    query: "do something",
    session: fakeSession(),
    chat: scriptedChat([{ action: "call_tool", tool: "ZohoMail_deleteEverything" }]).chat
  });

  assert.equal(unknown.status, "failed");
  assert.equal(unknown.reason, "INVALID_TOOL_CHOICE");

  const missing = await runToolAgent({
    query: "send an email",
    session: fakeSession(),
    chat: scriptedChat([
      { action: "call_tool", tool: "ZohoMail_sendEmail" },
      { arguments: {} }
    ]).chat
  });

  assert.equal(missing.status, "failed");
  assert.match(missing.reason, /MISSING_ARGUMENTS:to/);
});

test("APP-T5: the step limit forces a final answer", async () => {
  const responses = [];
  for (let i = 0; i < 4; i += 1) {
    responses.push({ action: "call_tool", tool: "ZohoMail_listEmails" }, { arguments: {} });
  }
  responses.push({ action: "answer", answer: "Your latest email is Hi.", sufficient: true });

  const model = scriptedChat(responses);
  const result = await runToolAgent({ query: "emails", session: fakeSession(), chat: model.chat });

  assert.equal(result.status, "answered");
  assert.match(model.seen.at(-1).messages.at(-1).content, /Answer now/);

  // Roles must alternate for Bedrock.
  const roles = model.seen.at(-1).messages.map(message => message.role);
  for (let i = 1; i < roles.length; i += 1) {
    assert.notEqual(roles[i], roles[i - 1]);
  }
});

test("APP-T6: schema helpers", () => {
  assert.deepEqual(missingRequired(LIST_SCHEMA, { path_variables: {}, query_params: {} }), [
    "path_variables.accountId",
    "query_params.fields"
  ]);

  assert.ok(describeArguments(LIST_SCHEMA).some(line => line.startsWith("- query_params.fields (string, required")));
  assert.equal(isReadOnly({ annotations: { readOnlyHint: true } }), true);
  assert.equal(isReadOnly({ annotations: {} }), false);
  assert.equal(isReadOnly({}), false);
  assert.equal(appOf("ZohoCRM_getRecords"), "CRM");
  assert.equal(resultText({ content: [{ type: "text", text: "x".repeat(7000) }] }).endsWith("…[truncated]"), true);
});

test("APP-T7: a CRM question never falls back to mail tools", async () => {
  const mailOnly = {
    ...fakeSession(),
    tools: async () => TOOLS.filter(tool => tool.app === "Mail")
  };
  let modelCalled = false;

  const result = await runToolAgent({
    query: "Show my open deals in CRM",
    session: mailOnly,
    chat: async () => { modelCalled = true; }
  });

  assert.equal(result.status, "app_unavailable");
  assert.deepEqual(result.apps, ["CRM"]);
  assert.deepEqual(result.availableApps, ["Mail"]);
  assert.equal(modelCalled, false);
});

test("APP-T8: named apps restrict the tools offered to the model", async () => {
  const model = scriptedChat([{ action: "answer", answer: "none", sufficient: true }]);

  await runToolAgent({ query: "Show my open deals in CRM", session: fakeSession(), chat: model.chat });

  const offered = JSON.parse(model.seen[0].messages[0].content).available_tools;
  assert.match(offered, /ZohoCRM_getRecords/);
  assert.doesNotMatch(offered, /ZohoMail_/);
});

test("APP-T9: app detection ignores ambiguous words", () => {
  const { detectApps } = require("../../src/assistant/tool-agent");

  assert.deepEqual(detectApps("Show my open deals in CRM"), ["CRM"]);
  assert.deepEqual(detectApps("which mail account am I using"), ["Mail"]);
  assert.deepEqual(detectApps("what are good AI agent use cases"), []);
});

test("APP-T10: answers that ignore the returned data are not accepted", async () => {
  const model = scriptedChat([
    { action: "call_tool", tool: "ZohoCRM_getRecords" },
    { arguments: {} },
    { action: "answer", answer: "Your Deals Data in CRM", sufficient: true }
  ]);

  const session = fakeSession({
    results: {
      ZohoCRM_getRecords: {
        structuredContent: {
          data: { data: [{ Deal_Name: "Test one", Amount: 100, Stage: "Qualification", Account_Name: { id: "1", name: "Test" }, $state: "save" }] }
        }
      }
    }
  });

  const result = await runToolAgent({ query: "show my deals data in crm", session, chat: model.chat });

  assert.equal(result.status, "insufficient");
  assert.equal(result.reason, "ANSWER_NOT_GROUNDED");
  assert.deepEqual(result.calls[0].records, [
    { Deal_Name: "Test one", Amount: 100, Stage: "Qualification", Account_Name: "Test" }
  ]);
});

test("APP-T11: grounded answers using record values are accepted", async () => {
  const model = scriptedChat([
    { action: "call_tool", tool: "ZohoCRM_getRecords" },
    { arguments: {} },
    { action: "answer", answer: "You have one deal: Test one, 100, in Qualification.", sufficient: true }
  ]);

  const session = fakeSession({
    results: {
      ZohoCRM_getRecords: { structuredContent: { data: { data: [{ Deal_Name: "Test one", Amount: 100, Stage: "Qualification" }] } } }
    }
  });

  const result = await runToolAgent({ query: "show my deals in crm", session, chat: model.chat });

  assert.equal(result.status, "answered");
});

test("APP-T12: missing Zoho scopes ask for a reconnect", async () => {
  const session = fakeSession({
    results: {
      ZohoCRM_getRecords: { isError: true, structuredContent: { status: "failure", data: { code: "OAUTH_SCOPE_MISMATCH" } } }
    }
  });

  await assert.rejects(
    runToolAgent({
      query: "show my deals in crm",
      session,
      chat: scriptedChat([{ action: "call_tool", tool: "ZohoCRM_getRecords" }, { arguments: {} }]).chat
    }),
    /ZOHO_SCOPE_MISSING/
  );
});

test("APP-T13: CRM requests always include the module's useful fields", () => {
  const { withCrmFields, crmModuleOf } = require("../../src/assistant/zoho-tools");
  const tool = {
    name: "ZohoCRM_getDealsRecords",
    inputSchema: { type: "object", properties: { query_params: { type: "object", properties: { fields: { type: "string" } } } } }
  };

  const args = withCrmFields(tool, { query_params: { fields: "id", per_page: 5 } });
  const fields = args.query_params.fields.split(",");

  assert.equal(args.query_params.per_page, 5);
  assert.ok(fields.includes("id"));
  assert.ok(fields.includes("Deal_Name"));
  assert.ok(fields.includes("Stage"));
  assert.equal(crmModuleOf("ZohoCRM_getLeadRecord"), "Leads");
});

test("APP-T14: a leads question is never answered with a deals tool", async () => {
  const { scopeCrmTools } = require("../../src/assistant/tool-agent");
  const dealsOnly = [{ name: "ZohoCRM_getDealsRecords", app: "CRM", description: "", inputSchema: {}, readOnly: true }];

  assert.deepEqual(scopeCrmTools("show my leads in crm", dealsOnly), { missing: ["CRM Leads"] });
  assert.equal(scopeCrmTools("show my deals in crm", dealsOnly).tools.length, 1);

  let modelCalled = false;
  const result = await runToolAgent({
    query: "show lead details in CRM",
    session: { ...fakeSession(), tools: async () => dealsOnly },
    chat: async () => { modelCalled = true; }
  });

  assert.equal(result.status, "app_unavailable");
  assert.deepEqual(result.apps, ["CRM Leads"]);
  assert.equal(modelCalled, false);
});
