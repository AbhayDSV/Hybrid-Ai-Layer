
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");

const root = path.resolve(__dirname, "..");

if (!process.env.API_KEY || !process.env.DEV_TENANT_ID) {
  throw new Error("API_KEY and DEV_TENANT_ID are required");
}

// Mock only external-service boundaries.
// Authentication and tenant middleware remain real.
const ragPath = require.resolve(
  path.join(root, "src/services/rag-context.service.js")
);

const orchestratorPath = require.resolve(
  path.join(root, "src/orchestration/orchestrator.js")
);

const auditPath = require.resolve(
  path.join(root, "src/repositories/audit.repository.js")
);

const chatPath = require.resolve(
  path.join(root, "src/routes/chat.routes.js")
);

const DOCUMENT_ID =
  "11111111-1111-4111-8111-111111111111";

const OTHER_DOCUMENT_ID =
  "22222222-2222-4222-8222-222222222222";

let retrievalCalls = [];
let orchestratorCalls = [];
let auditEvents = [];

let retrievalError = null;
let hasEvidence = true;

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

const authorizedCitation = {
  source_id: "S1",
  document_id: DOCUMENT_ID,
  document_name: "sample-policy.pdf",
  page_number: 2,
  chunk_index: 0
};

mockModule(ragPath, {
  prepareRagContext: async args => {
    retrievalCalls.push(args);

    if (retrievalError) {
      throw retrievalError;
    }

    return {
      context: hasEvidence
        ? JSON.stringify({
            source_id: "S1",
            document_id: DOCUMENT_ID,
            document_name: "sample-policy.pdf",
            page_number: 2,
            text:
              "Employees receive 24 days of annual leave."
          })
        : "",
      citations: hasEvidence
        ? [authorizedCitation]
        : [],
      evidenceCount: hasEvidence ? 1 : 0,
      hasEvidence,
      embeddingModel: "nomic-embed-text",
      retrievalCount: hasEvidence ? 1 : 0,
      retrievalRequestId: args.requestId
    };
  }
});

mockModule(orchestratorPath, {
  orchestrate: async (query, requestId, options) => {
    orchestratorCalls.push({
      query,
      requestId,
      options
    });

    if (options.mode === "rag") {
      return {
        success: true,
        request_id: requestId,
        answer:
          "Employees receive 24 days of annual leave.",
        provider: "ollama",
        model: "llama3.2:3b",
        mode: "rag",
        escalated: false,
        citations: [authorizedCitation],
        attempts: [{
          provider: "ollama",
          status: "accepted",
          duration_ms: 100
        }]
      };
    }

    return {
      success: true,
      request_id: requestId,
      answer: "A database stores structured information.",
      provider: "ollama",
      model: "llama3.2:3b",
      mode: "general",
      escalated: false,
      citations: [],
      attempts: []
    };
  }
});

mockModule(auditPath, {
  saveAuditEvent: async event => {
    auditEvents.push(structuredClone(event));
  }
});

// Load the REAL chat route after installing mocks.
delete require.cache[chatPath];

const chatRoutes = require(chatPath);

const app = express();

app.use(express.json());

// Reproduce server.js request-ID behavior.
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader("X-Request-ID", req.requestId);
  next();
});

app.use("/api", chatRoutes);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise(resolve => {
    const instance = app.listen(
      0,
      "127.0.0.1",
      () => resolve(instance)
    );
  });

  baseUrl =
    `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close(error =>
        error ? reject(error) : resolve()
      );
    });
  }
});

test.beforeEach(() => {
  retrievalCalls = [];
  orchestratorCalls = [];
  auditEvents = [];
  retrievalError = null;
  hasEvidence = true;
});

async function postChat(
  body,
  { apiKey = process.env.API_KEY, headers = {} } = {}
) {
  const requestHeaders = {
    "Content-Type": "application/json",
    ...headers
  };

  if (apiKey !== null) {
    requestHeaders["X-API-Key"] = apiKey;
  }

  const response = await fetch(
    `${baseUrl}/api/chat`,
    {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body)
    }
  );

  return {
    status: response.status,
    body: await response.json(),
    requestId: response.headers.get("X-Request-ID")
  };
}

function ragBody(overrides = {}) {
  return {
    query: "How many annual leave days are allowed?",
    mode: "rag",
    document_id: DOCUMENT_ID,
    limit: 5,
    ...overrides
  };
}

// C28: Real HTTP request reaches RAG and orchestrator.
test("C28: authenticated RAG chat returns citations", async () => {
  const response = await postChat(ragBody());

  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.provider, "ollama");

  assert.equal(retrievalCalls.length, 1);
  assert.equal(orchestratorCalls.length, 1);

  assert.deepEqual(
    response.body.citations,
    [authorizedCitation]
  );

  assert.equal(
    response.body.request_id,
    response.requestId
  );

  assert.equal(
    orchestratorCalls[0].options.mode,
    "rag"
  );

  assert.ok(
    auditEvents.some(
      event => event.event ===
        "CHAT_RAG_CONTEXT_PREPARED"
    )
  );
});

// C29: Unauthenticated requests never reach retrieval.
test("C29: missing API key blocks RAG", async () => {
  const response = await postChat(
    ragBody(),
    { apiKey: null }
  );

  assert.equal(response.status, 401);
  assert.equal(retrievalCalls.length, 0);
  assert.equal(orchestratorCalls.length, 0);
});

// C30: Tenant cannot be overridden by client data.
test("C30: tenant identity comes from server", async () => {
  const response = await postChat(
    ragBody({
      tenant_id: "tenant-attacker",
      tenantId: "tenant-attacker"
    }),
    {
      headers: {
        "X-Tenant-ID": "tenant-attacker"
      }
    }
  );

  assert.equal(response.status, 200);

  assert.equal(
    retrievalCalls[0].tenantId,
    process.env.DEV_TENANT_ID
  );

  assert.equal(
    orchestratorCalls[0].options.authContext.tenantId,
    process.env.DEV_TENANT_ID
  );

  assert.notEqual(
    retrievalCalls[0].tenantId,
    "tenant-attacker"
  );
});

// C31: Explicit document scope is preserved.
test("C31: document UUID scopes retrieval", async () => {
  const response = await postChat(
    ragBody({
      document_id: OTHER_DOCUMENT_ID,
      limit: 3
    })
  );

  assert.equal(response.status, 200);

  assert.equal(
    retrievalCalls[0].documentId,
    OTHER_DOCUMENT_ID
  );

  assert.equal(retrievalCalls[0].limit, 3);
});

// C32: No evidence must not trigger inference.
test("C32: no evidence blocks model execution", async () => {
  hasEvidence = false;

  const response = await postChat(ragBody());

  assert.equal(response.status, 200);
  assert.equal(response.body.success, false);
  assert.equal(response.body.provider, "none");

  assert.deepEqual(response.body.citations, []);
  assert.equal(orchestratorCalls.length, 0);

  assert.ok(
    auditEvents.some(
      event => event.event === "CHAT_RAG_NO_EVIDENCE"
    )
  );
});

// C33: Invalid document UUID is rejected.
test("C33: invalid document UUID returns 400", async () => {
  const response = await postChat(
    ragBody({
      document_id: "invalid-document-id"
    })
  );

  assert.equal(response.status, 400);
  assert.equal(retrievalCalls.length, 0);
  assert.equal(orchestratorCalls.length, 0);
});

// C34: General chat must not retrieve RAG documents.
test("C34: general mode bypasses RAG retrieval", async () => {
  const response = await postChat({
    query: "Explain what a database is.",
    mode: "general"
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);

  assert.equal(retrievalCalls.length, 0);
  assert.equal(orchestratorCalls.length, 1);

  assert.equal(
    orchestratorCalls[0].options.mode,
    "general"
  );

  assert.equal(
    orchestratorCalls[0].options.ragContext,
    undefined
  );
});

// C35: Retrieval failure must block model execution.
test("C35: retrieval failure returns controlled error", async () => {
  retrievalError = new Error(
    "SIMULATED_RETRIEVAL_FAILURE"
  );

  const response = await postChat(ragBody());

  assert.equal(response.status, 503);
  assert.equal(response.body.success, false);

  assert.equal(orchestratorCalls.length, 0);

  assert.ok(
    !JSON.stringify(response.body).includes(
      "SIMULATED_RETRIEVAL_FAILURE"
    )
  );

  assert.ok(
    auditEvents.some(
      event => event.event === "CHAT_REQUEST_FAILED"
    )
  );
});


test("C36: unavailable document returns safe 404", async () => {
  retrievalError = new Error("DOCUMENT_NOT_AVAILABLE");

  const response = await postChat(ragBody());

  assert.equal(response.status, 404);
  assert.equal(response.body.success, false);

  assert.equal(
    response.body.error,
    "Document not found or unavailable"
  );

  assert.equal(retrievalCalls.length, 1);
  assert.equal(orchestratorCalls.length, 0);

  // Do not reveal internal details or document content.
  const serialized = JSON.stringify(response.body);

  assert.ok(!serialized.includes("DOCUMENT_NOT_AVAILABLE"));
  assert.ok(!serialized.includes("tenant-attacker"));

  assert.ok(auditEvents.some(event =>
    event.event === "CHAT_REQUEST_FAILED" &&
    event.details?.httpStatus === 404
  ));
});
