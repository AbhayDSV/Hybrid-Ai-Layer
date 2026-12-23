
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");

// Run from the hybrid-ai-gateway project.
const root = path.resolve(__dirname, "..");

const localPath = require.resolve(
  path.join(root, "src/providers/ollama.provider.js")
);
const cloudPath = require.resolve(
  path.join(root, "src/providers/bedrock.provider.js")
);
const auditPath = require.resolve(
  path.join(root, "src/repositories/audit.repository.js")
);
const orchestratorPath = require.resolve(
  path.join(root, "src/orchestration/orchestrator.js")
);

// Test doubles replace external services.
// No MongoDB, Ollama or AWS connections are made.
let localResponse;
let cloudCalls = 0;
let auditEvents = [];

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

mockModule(localPath, {
  generateLocal: async () => localResponse
});

mockModule(cloudPath, {
  generateCloud: async () => {
    cloudCalls++;
    throw new Error("UNEXPECTED_BEDROCK_CALL");
  }
});

mockModule(auditPath, {
  saveAuditEvent: async event => {
    auditEvents.push(event);
  }
});

// Load the real orchestrator AFTER installing mocks.
delete require.cache[orchestratorPath];

const { orchestrate } = require(orchestratorPath);

const originalEnv = {
  AUDIT_HMAC_KEY: process.env.AUDIT_HMAC_KEY,
  CLOUD_FALLBACK_ENABLED: process.env.CLOUD_FALLBACK_ENABLED,
  RAG_CLOUD_FALLBACK_ENABLED:
    process.env.RAG_CLOUD_FALLBACK_ENABLED
};

process.env.AUDIT_HMAC_KEY = "integration-test-key-only";
process.env.CLOUD_FALLBACK_ENABLED = "true";
process.env.RAG_CLOUD_FALLBACK_ENABLED = "false";

const authContext = {
  tenantId: "tenant-test-001",
  actorId: "test-user",
  permissions: ["documents:read"]
};

const ragContext = {
  context: JSON.stringify({
    source_id: "S1",
    document_id: "test-document",
    document_name: "leave-policy.pdf",
    page_number: 2,
    text: "Employees receive 24 days of annual leave per year."
  }),
  citations: [{
    source_id: "S1",
    document_id: "test-document",
    document_name: "leave-policy.pdf",
    page_number: 2,
    chunk_index: 0
  }],
  evidenceCount: 1,
  hasEvidence: true
};

async function runCase(response) {
  localResponse = {
    provider: "ollama",
    model: "llama3.2:3b",
    ...response
  };

  cloudCalls = 0;
  auditEvents = [];

  const requestId = crypto.randomUUID();

  const result = await orchestrate(
    "How many annual leave days do employees receive?",
    requestId,
    {
      mode: "rag",
      ragContext,
      authContext
    }
  );

  return { result, requestId };
}

test("C1: supported answer accepted by Ollama", async () => {
  const { result, requestId } = await runCase({
    answer: "Employees receive 24 days of annual leave.",
    sufficient: true,
    sourceIds: ["S1"]
  });

  assert.equal(result.success, true);
  assert.equal(result.provider, "ollama");
  assert.equal(result.escalated, false);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].source_id, "S1");
  assert.equal(cloudCalls, 0);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.status === "accepted"
  ));

  assert.ok(auditEvents.every(event =>
    event.requestId === requestId &&
    event.tenantId === authContext.tenantId
  ));
});

test("C2: unsupported numerical claim rejected", async () => {
  const { result } = await runCase({
    answer: "Employees receive 30 days of annual leave.",
    sufficient: true,
    sourceIds: ["S1"]
  });

  assert.equal(result.success, false);
  assert.equal(result.provider, "none");
  assert.deepEqual(result.citations, []);
  assert.equal(cloudCalls, 0);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.details?.reason === "UNSUPPORTED_NUMERIC_CLAIMS"
  ));

  assert.ok(auditEvents.some(event =>
    event.event === "CLOUD_FALLBACK_DENIED"
  ));

  assert.ok(!result.answer.includes("30 days"));
});

test("C3: fabricated source ID rejected", async () => {
  const { result } = await runCase({
    answer: "Employees receive 24 days of annual leave.",
    sufficient: true,
    sourceIds: ["S99"]
  });

  assert.equal(result.success, false);
  assert.equal(result.provider, "none");
  assert.deepEqual(result.citations, []);
  assert.equal(cloudCalls, 0);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.details?.reason ===
      "UNAUTHORIZED_SOURCE_REFERENCE"
  ));
});

test("C4: missing citations rejected", async () => {
  const { result } = await runCase({
    answer: "Employees receive 24 days of annual leave.",
    sufficient: true,
    sourceIds: []
  });

  assert.equal(result.success, false);
  assert.deepEqual(result.citations, []);
  assert.equal(cloudCalls, 0);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.details?.reason === "MISSING_SOURCE_CITATIONS"
  ));
});

process.on("exit", () => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

