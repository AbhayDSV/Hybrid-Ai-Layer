"use strict";

const crypto = require("node:crypto");

const { orchestrate: defaultOrchestrate } =
  require("../orchestration/orchestrator");

const { prepareRagContext: defaultPrepareRagContext } =
  require("../services/rag-context.service");

const { saveAuditEvent: defaultSaveAuditEvent } =
  require("../repositories/audit.repository");

const { createRouter } = require("./router");
const { runToolAgent: defaultRunToolAgent } = require("./tool-agent");
const { chatLocal, chatCloud } = require("./llm-chat");
const { openZohoToolSession, resultText, toolFailed } = require("./zoho-tools");

// The employee's single Zoho MCP connection covers every app the
// MCP server exposes. It is stored under the original "mail" key
// and gated by the zoho:mail:read permission for compatibility
// with the existing OAuth flow.
const ZOHO_CONNECTION_PRODUCT = "mail";
const ZOHO_PERMISSION = "zoho:mail:read";

// Errors that mean the employee must (re)connect Zoho.
const RECONNECT_ERRORS = new Set([
  "ZOHO_CONNECT_REQUIRED",
  "MCP_TOKEN_EXPIRED_RECONNECT_REQUIRED",
  "MCP_EMPLOYEE_CONNECTION_FAILED",
  "MCP_STORED_TOKEN_INVALID",
  "MCP_CREDENTIALS_NOT_FOUND",
  "MCP_TOKEN_REFRESH_CONFLICT",
  "MCP_CONNECTION_OWNERSHIP_DENIED",
  "ZOHO_SCOPE_MISSING"
]);

const PREVIEW_CHARS = 200;

function zohoEnabled() {
  return process.env.MCP_ENABLED === "true";
}

function zohoCloudAllowed() {
  return (
    process.env.CLOUD_FALLBACK_ENABLED === "true" &&
    process.env.ZOHO_CLOUD_FALLBACK_ENABLED === "true" &&
    Boolean(process.env.BEDROCK_MODEL_ID)
  );
}

// Records returned by Zoho, shown to the user next to the answer so
// they always see the real data, not only the model's summary.
function toolData(calls = []) {
  return calls
    .filter(call => call.records?.length)
    .map(call => ({ tool: call.tool, app: call.app, records: call.records }));
}

function writeToolsMode() {
  return process.env.ASSISTANT_WRITE_TOOLS === "off" ? "off" : "confirm";
}

function createAssistant({
  connectionStore,
  zohoService,
  queryLogs,
  pendingActions,
  orchestrate = defaultOrchestrate,
  prepareRagContext = defaultPrepareRagContext,
  saveAuditEvent = defaultSaveAuditEvent,
  routeQuestion = createRouter(),
  runToolAgent = defaultRunToolAgent,
  openSession = openZohoToolSession,
  chat = { local: chatLocal, cloud: chatCloud }
} = {}) {
  if (
    typeof connectionStore?.getForIdentity !== "function" ||
    typeof zohoService?.connectForIdentity !== "function" ||
    typeof queryLogs?.record !== "function" ||
    typeof pendingActions?.create !== "function"
  ) {
    throw new Error("ASSISTANT_CONFIG_INVALID");
  }

  function newLog(identity, requestId, query) {
    const includeQuestion = process.env.AUDIT_INCLUDE_QUERY === "true";

    return {
      requestId,
      tenantId: identity.tenantId,
      actorId: identity.actorId,
      actorEmail: identity.email || null,
      actorRole: identity.role || null,
      // Raw questions are stored only when explicitly enabled.
      questionHash: crypto.createHash("sha256").update(query).digest("hex"),
      questionPreview: includeQuestion ? query.slice(0, PREVIEW_CHARS) : null,
      route: "none",
      routeSource: null,
      routeReason: null,
      routesTried: [],
      tools: [],
      evidenceCount: 0,
      finalProvider: "none",
      model: null,
      escalated: false,
      fallbackReason: null,
      attempts: [],
      success: false,
      errorCode: null,
      latencyMs: 0
    };
  }

  function finisher(log, started) {
    return function finish(response) {
      log.latencyMs = Date.now() - started;

      return queryLogs.record(log).then(() => ({
        request_id: log.requestId,
        route: log.route,
        route_source: log.routeSource,
        provider: log.finalProvider,
        model: log.model,
        escalated: log.escalated,
        tools: log.tools.map(tool => tool.name),
        processing_time_ms: log.latencyMs,
        citations: [],
        ...response
      }));
    };
  }

  async function openZoho(identity, log, finish) {
    const connection = await connectionStore.getForIdentity(identity, ZOHO_CONNECTION_PRODUCT);

    if (!connection) {
      log.errorCode = "ZOHO_CONNECT_REQUIRED";
      return {
        response: await finish({
          success: false,
          action: "connect_zoho",
          answer: "Connect your Zoho account so I can work with your Zoho apps."
        })
      };
    }

    try {
      return { session: await openSession({ identity, connection, zohoService }) };
    } catch (error) {
      return { response: await zohoFailure(error, log, finish) };
    }
  }

  function zohoFailure(error, log, finish) {
    const code = String(error?.message || "ZOHO_TOOLS_FAILED");
    log.errorCode = code.slice(0, 80);

    if (RECONNECT_ERRORS.has(code)) {
      return finish({
        success: false,
        action: "connect_zoho",
        answer: code === "ZOHO_SCOPE_MISSING"
          ? "Your Zoho approval doesn't include this app yet. Click \"Reconnect Zoho\" to grant access."
          : "Your Zoho connection has expired. Please reconnect Zoho."
      });
    }

    return finish({
      success: false,
      answer: "I couldn't reach your Zoho apps right now. Please try again shortly."
    });
  }

  // -------------------------------------------
  // Zoho: any tool on the organization's MCP server
  // -------------------------------------------

  async function answerWithZoho({ identity, query, requestId, log, finish }) {
    log.route = "zoho";
    log.routesTried.push("zoho");

    const opened = await openZoho(identity, log, finish);
    if (opened.response) return opened.response;

    const { session } = opened;

    const recordTool = entry => log.tools.push(entry);

    async function attempt(provider, chatFn) {
      const attemptStarted = Date.now();

      try {
        const result = await runToolAgent({
          query,
          session,
          chat: chatFn,
          context: {
            email: identity.email || null,
            today: new Date().toISOString().slice(0, 10)
          },
          onToolCall: recordTool
        });

        log.attempts.push({
          route: "zoho",
          provider,
          model: result.model || null,
          status: result.status,
          reason: result.reason || null,
          duration_ms: Date.now() - attemptStarted
        });

        return result;
      } catch (error) {
        const code = String(error?.message || "AGENT_FAILED");

        // Connection problems are not fixed by a bigger model.
        if (RECONNECT_ERRORS.has(code)) throw error;

        log.attempts.push({
          route: "zoho",
          provider,
          model: null,
          status: "failed",
          reason: code.slice(0, 80),
          duration_ms: Date.now() - attemptStarted
        });

        return { status: "failed", reason: code };
      }
    }

    try {
      await saveAuditEvent({
        tenantId: identity.tenantId,
        requestId,
        event: "ZOHO_AGENT_STARTED",
        provider: "assistant",
        status: "started",
        details: { actorId: identity.actorId }
      });

      let result = await attempt("ollama", chat.local);

      // Local model could not finish: escalate the whole task.
      if (["failed", "insufficient"].includes(result.status)) {
        log.fallbackReason = result.reason || result.status.toUpperCase();

        if (zohoCloudAllowed()) {
          log.escalated = true;
          result = await attempt("amazon-bedrock", chat.cloud);
        }
      }

      const provider = log.escalated ? "amazon-bedrock" : "ollama";

      await saveAuditEvent({
        tenantId: identity.tenantId,
        requestId,
        event: "ZOHO_AGENT_COMPLETED",
        provider: "assistant",
        status: result.status,
        details: {
          escalated: log.escalated,
          toolCalls: log.tools.length,
          reason: result.reason || null
        }
      });

      // The question names a Zoho app that the organization's MCP
      // server does not expose. A bigger model cannot fix that.
      if (result.status === "app_unavailable") {
        log.errorCode = "ZOHO_APP_NOT_ENABLED";

        return finish({
          success: false,
          answer:
            `Zoho ${result.apps.join(", ")} is not connected to this assistant yet ` +
            `(available: ${result.availableApps.join(", ") || "none"}). ` +
            "Ask your administrator to add it to the Zoho MCP server, then use \"Reconnect Zoho\"."
        });
      }

      if (result.status === "needs_confirmation") {
        log.finalProvider = provider;
        log.model = result.model || null;

        if (writeToolsMode() === "off") {
          log.errorCode = "WRITE_TOOLS_DISABLED";
          return finish({
            success: false,
            answer: "Actions that change Zoho data are turned off for this assistant."
          });
        }

        const action = await pendingActions.create({
          tenantId: identity.tenantId,
          actorId: identity.actorId,
          requestId,
          tool: result.tool,
          app: result.app,
          args: result.arguments,
          reason: result.reason
        });

        log.success = true;
        log.pendingActionId = action.actionId;

        return finish({
          success: true,
          answer: `This needs your approval: ${result.tool} will change data in Zoho ${result.app}. Review the details and confirm.`,
          pending_action: {
            action_id: action.actionId,
            tool: action.tool,
            app: action.app,
            arguments: action.arguments,
            reason: action.reason,
            expires_at: action.expiresAt
          }
        });
      }

      if (result.status === "answered") {
        log.finalProvider = provider;
        log.model = result.model || null;
        log.success = true;
        log.evidenceCount = result.calls?.length || 0;

        return finish({
          success: true,
          answer: result.answer,
          citations: (result.calls || []).map((call, index) => ({
            source_id: `T${index + 1}`,
            type: "tool",
            tool: call.tool,
            app: call.app
          })),
          data: toolData(result.calls)
        });
      }

      log.errorCode = String(result.reason || "ZOHO_AGENT_FAILED").slice(0, 80);

      // Tell the user exactly which details were missing.
      const missing = String(result.reason || "").startsWith("MISSING_ARGUMENTS:")
        ? result.reason.slice("MISSING_ARGUMENTS:".length).split(",").map(path => path.split(".").pop())
        : null;

      return finish({
        success: false,
        data: toolData(result.calls),
        answer: result.answer || (missing
          ? `I need a few more details to do that in Zoho: ${missing.join(", ")}.`
          : "I couldn't complete that with your Zoho apps. Try rephrasing, or be more specific about the app and record.")
      });
    } catch (error) {
      return zohoFailure(error, log, finish);
    } finally {
      await session.close();
    }
  }

  // -------------------------------------------
  // Main entry point
  // -------------------------------------------

  async function ask({ identity, query, requestId }) {
    const started = Date.now();
    const permissions = identity.permissions || [];

    const canRag = permissions.includes("documents:read");
    const canZoho = permissions.includes(ZOHO_PERMISSION) && zohoEnabled();

    const log = newLog(identity, requestId, query);
    const finish = finisher(log, started);

    function respond(route, result) {
      log.route = route;
      log.finalProvider = result.provider || "none";
      log.model = result.model || null;
      log.escalated = Boolean(result.escalated);
      log.fallbackReason = result.fallback_reason || null;
      log.success = Boolean(result.success);
      log.attempts.push(...(result.attempts || []).map(attempt => ({ route, ...attempt })));

      return finish({
        success: Boolean(result.success),
        answer: result.answer,
        citations: result.citations || []
      });
    }

    await saveAuditEvent({
      tenantId: identity.tenantId,
      requestId,
      event: "ASSISTANT_QUESTION_RECEIVED",
      provider: "assistant",
      status: "accepted",
      details: { actorId: identity.actorId, questionHash: log.questionHash }
    });

    const decision = await routeQuestion(query, { canZoho, canRag });

    log.routeSource = decision.source;
    log.routeReason = decision.reason;

    await saveAuditEvent({
      tenantId: identity.tenantId,
      requestId,
      event: "ASSISTANT_QUERY_ROUTED",
      provider: "assistant",
      status: "success",
      details: { route: decision.route, source: decision.source, reason: decision.reason }
    });

    if (decision.route === "zoho") {
      return answerWithZoho({ identity, query, requestId, log, finish });
    }

    // -----------------------------------------
    // RAG: organization documents
    // -----------------------------------------

    let ragContext = null;

    if (canRag && decision.route !== "general") {
      try {
        ragContext = await prepareRagContext({
          query,
          tenantId: identity.tenantId,
          requestId,
          limit: 5
        });
      } catch (error) {
        // Retrieval problems must not block a general answer.
        log.errorCode = "RAG_RETRIEVAL_FAILED";
        console.error("ASSISTANT_RAG_RETRIEVAL_FAILED", {
          request_id: requestId,
          error_type: error?.name || "Error"
        });
      }
    }

    if (ragContext?.hasEvidence) {
      log.routesTried.push("rag");
      log.evidenceCount = ragContext.evidenceCount;

      const result = await orchestrate(query, requestId, {
        mode: "rag",
        ragContext,
        authContext: identity,
        // A speculative attempt (router undecided) stays local;
        // a confirmed company question may escalate to Bedrock.
        allowCloud: decision.route === "rag"
      });

      if (result.success || decision.route === "rag") {
        return respond("rag", result);
      }

      // Evidence was not relevant; answer as a general question.
      log.attempts.push(...(result.attempts || []).map(attempt => ({ route: "rag", ...attempt })));
    } else if (decision.route === "rag") {
      // Company-specific question with no evidence: never let a
      // model invent an organization's policy.
      log.route = "rag";
      log.routesTried.push("rag");

      return finish({
        success: false,
        answer: "I couldn't find this in your organization's documents. Ask your administrator to upload the relevant document."
      });
    }

    // -----------------------------------------
    // General: local model, then Bedrock
    // -----------------------------------------

    log.routesTried.push("general");

    const result = await orchestrate(query, requestId, {
      mode: "general",
      authContext: identity,
      requiresVerification: process.env.GENERAL_VERIFICATION_MODE === "cloud"
    });

    return respond("general", result);
  }

  // -------------------------------------------
  // Confirm or cancel a pending Zoho action
  // -------------------------------------------

  async function decideAction({ identity, actionId, decision, requestId }) {
    const started = Date.now();
    const log = newLog(identity, requestId, `action:${actionId}:${decision}`);
    const finish = finisher(log, started);

    log.route = "zoho";
    log.routeSource = "confirmation";
    log.pendingActionId = actionId;
    log.confirmation = decision === "confirm" ? "confirmed" : "cancelled";

    const action = await pendingActions.claim({
      actionId,
      tenantId: identity.tenantId,
      actorId: identity.actorId,
      status: decision === "confirm" ? "executing" : "cancelled"
    });

    if (!action) {
      throw new Error("ACTION_NOT_FOUND");
    }

    log.routeReason = action.tool;

    if (decision !== "confirm") {
      log.success = true;
      return finish({ success: true, answer: "Cancelled. Nothing was changed in Zoho." });
    }

    const opened = await openZoho(identity, log, finish);

    if (opened.response) {
      await pendingActions.finish(actionId, { status: "failed", outcome: "failure", errorCode: log.errorCode });
      return opened.response;
    }

    const toolStarted = Date.now();

    try {
      const result = await opened.session.call(action.tool, action.arguments);
      const failed = toolFailed(result);

      log.tools.push({
        name: action.tool,
        app: action.app,
        readOnly: false,
        outcome: failed ? "failure" : "success",
        latencyMs: Date.now() - toolStarted
      });

      await pendingActions.finish(actionId, {
        status: failed ? "failed" : "completed",
        outcome: failed ? "failure" : "success"
      });

      await saveAuditEvent({
        tenantId: identity.tenantId,
        requestId,
        event: "ZOHO_ACTION_EXECUTED",
        provider: "assistant",
        status: failed ? "failed" : "success",
        details: { actionId, tool: action.tool, app: action.app, actorId: identity.actorId }
      });

      log.success = !failed;

      if (failed) {
        log.errorCode = "ZOHO_ACTION_FAILED";
        return finish({
          success: false,
          answer: `Zoho rejected the action: ${resultText(result).slice(0, 300)}`
        });
      }

      return finish({
        success: true,
        answer: `Done. ${action.tool} completed in Zoho ${action.app}.`
      });
    } catch (error) {
      log.tools.push({
        name: action.tool,
        app: action.app,
        readOnly: false,
        outcome: "failure",
        errorCode: String(error?.message || "TOOL_FAILED").slice(0, 80),
        latencyMs: Date.now() - toolStarted
      });

      await pendingActions.finish(actionId, {
        status: "failed",
        outcome: "failure",
        errorCode: String(error?.message || "TOOL_FAILED").slice(0, 80)
      });

      return zohoFailure(error, log, finish);
    } finally {
      await opened.session.close();
    }
  }

  return Object.freeze({ ask, decideAction });
}

module.exports = {
  createAssistant
};
