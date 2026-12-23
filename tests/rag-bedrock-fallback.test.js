
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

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

// Mock state: no external services are called.
let localResponse;
let cloudResponse;
let cloudCalls;
let localCalls;
let cloudArguments;
let localArguments;
let auditEvents;

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

mockModule(localPath, {
  generateLocal: async (query, options) => {
    localCalls++;
    localArguments = { query, options };

    return {
      provider: "ollama",
      model: "llama3.2:3b",
      ...localResponse
    };
  }
});

mockModule(cloudPath, {
  generateCloud: async (query, options) => {
    cloudCalls++;
    cloudArguments = { query, options };

    return {
      provider: "amazon-bedrock",
      model: "mock-bedrock-model",
      usage: {
        input_tokens: 100,
        output_tokens: 40
      },
      ...cloudResponse
    };
  }
});

mockModule(auditPath, {
  saveAuditEvent: async event => {
    auditEvents.push(event);
  }
});

// Load the real orchestrator after installing mocks.
delete require.cache[orchestratorPath];

const { orchestrate } = require(orchestratorPath);

const originalEnv = {
  AUDIT_HMAC_KEY: process.env.AUDIT_HMAC_KEY,
  CLOUD_FALLBACK_ENABLED:
    process.env.CLOUD_FALLBACK_ENABLED,
  RAG_CLOUD_FALLBACK_ENABLED:
    process.env.RAG_CLOUD_FALLBACK_ENABLED,
  BEDROCK_MODEL_ID:
    process.env.BEDROCK_MODEL_ID
};

process.env.AUDIT_HMAC_KEY = "local-test-key-not-production";
process.env.CLOUD_FALLBACK_ENABLED = "true";
process.env.BEDROCK_MODEL_ID = "mock-bedrock-model";

const authContext = {
  tenantId: "tenant-test-001",
  actorId: "integration-test-client",
  permissions: ["documents:read"]
};

const ragContext = {
  context: JSON.stringify({
    source_id: "S1",
    document_id: "test-document-001",
    document_name: "leave-policy.pdf",
    page_number: 2,
    text:
      "Employees receive 24 days of annual leave " +
      "per calendar year."
  }),
  citations: [{
    source_id: "S1",
    document_id: "test-document-001",
    document_name: "leave-policy.pdf",
    page_number: 2,
    chunk_index: 0
  }],
  evidenceCount: 1,
  hasEvidence: true
};

const correctAnswer = {
  answer: "Employees receive 24 days of annual leave.",
  sufficient: true,
  sourceIds: ["S1"]
};

const wrongAnswer = {
  answer: "Employees receive 30 days of annual leave.",
  sufficient: true,
  sourceIds: ["S1"]
};

async function runCase({
  local,
  cloud = correctAnswer,
  ragCloudEnabled = false
}) {
  localResponse = local;
  cloudResponse = cloud;

  cloudCalls = 0;
  localCalls = 0;
  cloudArguments = null;
  localArguments = null;
  auditEvents = [];

  // Modifies only this isolated Node test process.
  process.env.RAG_CLOUD_FALLBACK_ENABLED =
    String(ragCloudEnabled);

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

function hasAudit(eventName, status) {
  return auditEvents.some(event =>
    event.event === eventName &&
    (status === undefined || event.status === status)
  );
}

function assertAuditContext(requestId) {
  assert.ok(auditEvents.length > 0);

  for (const event of auditEvents) {
    assert.equal(event.requestId, requestId);
    assert.equal(event.tenantId, authContext.tenantId);
  }
}

// C5: Authorized fallback receives identical evidence.
test("C5: authorized Bedrock fallback", async () => {
  const { result, requestId } = await runCase({
    local: wrongAnswer,
    cloud: correctAnswer,
    ragCloudEnabled: true
  });

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 1);

  assert.equal(result.success, true);
  assert.equal(result.provider, "amazon-bedrock");
  assert.equal(result.escalated, true);

  assert.equal(
    result.fallback_reason,
    "UNSUPPORTED_NUMERIC_CLAIMS"
  );

  // Same question and exact same context object.
  assert.equal(
    localArguments.query,
    cloudArguments.query
  );

  assert.strictEqual(
    localArguments.options.ragContext,
    ragContext
  );

  assert.strictEqual(
    cloudArguments.options.ragContext,
    ragContext
  );

  assert.deepEqual(
    result.citations.map(c => c.source_id),
    ["S1"]
  );

  assert.ok(
    hasAudit("CLOUD_FALLBACK_APPROVED", "approved")
  );

  assert.ok(
    hasAudit("ANSWER_EVALUATED", "accepted")
  );

  assertAuditContext(requestId);
});

// C6: Confidential evidence must not reach Bedrock.
test("C6: disabled RAG cloud blocks Bedrock", async () => {
  const { result, requestId } = await runCase({
    local: wrongAnswer,
    ragCloudEnabled: false
  });

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);
  assert.equal(cloudArguments, null);

  assert.equal(result.success, false);
  assert.equal(result.provider, "none");
  assert.equal(result.escalated, false);
  assert.deepEqual(result.citations, []);

  assert.ok(
    hasAudit("CLOUD_FALLBACK_DENIED", "denied")
  );

  assert.ok(
    !hasAudit("CLOUD_FALLBACK_APPROVED")
  );

  assert.ok(!result.answer.includes("30 days"));

  assertAuditContext(requestId);
});

// C7: Correct local answer must avoid cloud cost.
test("C7: accepted Ollama skips Bedrock", async () => {
  const { result, requestId } = await runCase({
    local: correctAnswer,
    ragCloudEnabled: true
  });

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);

  assert.equal(result.success, true);
  assert.equal(result.provider, "ollama");
  assert.equal(result.escalated, false);
  assert.equal(result.citations.length, 1);

  assert.ok(
    !hasAudit("CLOUD_FALLBACK_APPROVED")
  );

  assertAuditContext(requestId);
});

// C8: Cloud answer must pass the same evaluator.
test("C8: unsupported Bedrock claim rejected", async () => {
  const { result, requestId } = await runCase({
    local: wrongAnswer,
    cloud: {
      answer: "Employees receive 45 days of annual leave.",
      sufficient: true,
      sourceIds: ["S1"]
    },
    ragCloudEnabled: true
  });

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 1);

  assert.equal(result.success, false);
  assert.equal(result.provider, "none");
  assert.deepEqual(result.citations, []);

  assert.ok(!result.answer.includes("45 days"));

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.provider === "amazon-bedrock" &&
    event.status === "rejected" &&
    event.details?.reason ===
      "UNSUPPORTED_NUMERIC_CLAIMS"
  ));

  assertAuditContext(requestId);
});

// C9: Fabricated cloud citation must not escape.
test("C9: Bedrock fabricated citation rejected", async () => {
  const { result, requestId } = await runCase({
    local: wrongAnswer,
    cloud: {
      answer: "Employees receive 24 days of annual leave.",
      sufficient: true,
      sourceIds: ["S99"]
    },
    ragCloudEnabled: true
  });

  assert.equal(cloudCalls, 1);
  assert.equal(result.success, false);
  assert.equal(result.provider, "none");
  assert.deepEqual(result.citations, []);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.provider === "amazon-bedrock" &&
    event.status === "rejected" &&
    event.details?.reason ===
      "UNAUTHORIZED_SOURCE_REFERENCE"
  ));

  assertAuditContext(requestId);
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

