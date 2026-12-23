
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

// Mock state
let localResponse;
let cloudResponse;
let failAuditEvent;
let auditEvents;
let localCalls;
let cloudCalls;

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

mockModule(localPath, {
  generateLocal: async () => {
    localCalls++;

    return {
      provider: "ollama",
      model: "llama3.2:3b",
      ...localResponse
    };
  }
});

mockModule(cloudPath, {
  generateCloud: async () => {
    cloudCalls++;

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
    if (event.event === failAuditEvent) {
      const error = new Error("AUDIT_WRITE_FAILED");
      error.code = "AUDIT_WRITE_FAILED";
      throw error;
    }

    // Simulate a successfully acknowledged audit write.
    auditEvents.push(structuredClone(event));
  }
});

// Load real orchestrator after installing mocks.
delete require.cache[orchestratorPath];

const { orchestrate } = require(orchestratorPath);

const originalEnv = {
  AUDIT_HMAC_KEY: process.env.AUDIT_HMAC_KEY,
  CLOUD_FALLBACK_ENABLED:
    process.env.CLOUD_FALLBACK_ENABLED,
  RAG_CLOUD_FALLBACK_ENABLED:
    process.env.RAG_CLOUD_FALLBACK_ENABLED,
  BEDROCK_MODEL_ID: process.env.BEDROCK_MODEL_ID
};

process.env.AUDIT_HMAC_KEY = "audit-test-key-only";
process.env.CLOUD_FALLBACK_ENABLED = "true";
process.env.RAG_CLOUD_FALLBACK_ENABLED = "false";
process.env.BEDROCK_MODEL_ID = "mock-bedrock-model";

const authContext = {
  tenantId: "tenant-audit-test-001",
  actorId: "audit-test-user",
  permissions: ["documents:read"]
};

const ragContext = {
  context: JSON.stringify({
    source_id: "S1",
    document_id: "test-document",
    document_name: "leave-policy.pdf",
    page_number: 2,
    text:
      "Employees receive 24 days of annual leave " +
      "per calendar year."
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

const validAnswer = {
  answer: "Employees receive 24 days of annual leave.",
  sufficient: true,
  sourceIds: ["S1"]
};

const invalidAnswer = {
  answer: "Employees receive 30 days of annual leave.",
  sufficient: true,
  sourceIds: ["S1"]
};

async function runCase({
  local = validAnswer,
  cloud = validAnswer,
  failOn = null,
  ragCloudEnabled = false
} = {}) {
  localResponse = local;
  cloudResponse = cloud;
  failAuditEvent = failOn;

  auditEvents = [];
  localCalls = 0;
  cloudCalls = 0;

  process.env.RAG_CLOUD_FALLBACK_ENABLED =
    String(ragCloudEnabled);

  const requestId = crypto.randomUUID();

  try {
    const result = await orchestrate(
      "How many annual leave days do employees receive?",
      requestId,
      {
        mode: "rag",
        ragContext,
        authContext
      }
    );

    return {
      result,
      error: null,
      requestId
    };
  } catch (error) {
    return {
      result: null,
      error,
      requestId
    };
  }
}

function countEvent(name) {
  return auditEvents.filter(
    event => event.event === name
  ).length;
}

function assertAuditCorrelation(requestId) {
  assert.ok(
    auditEvents.length > 0,
    "Expected at least one acknowledged audit event"
  );

  for (const event of auditEvents) {
    assert.equal(
      event.requestId,
      requestId,
      "Incorrect request ID"
    );

    assert.equal(
      event.tenantId,
      authContext.tenantId,
      "Incorrect tenant ID"
    );

    assert.equal(
      typeof event.event,
      "string"
    );

    assert.equal(
      typeof event.status,
      "string"
    );
  }
}

// C10: Initial audit failure prevents inference.
test("C10: initial audit failure blocks all models", async () => {
  const { result, error } = await runCase({
    failOn: "QUERY_RECEIVED"
  });

  assert.equal(result, null);
  assert.equal(error?.code, "AUDIT_WRITE_FAILED");

  assert.equal(localCalls, 0);
  assert.equal(cloudCalls, 0);
  assert.equal(auditEvents.length, 0);
});

// C11: A failure after local inference must not
// silently escalate to Bedrock.
test("C11: evaluation audit failure stops fallback", async () => {
  const { result, error, requestId } = await runCase({
    local: validAnswer,
    failOn: "ANSWER_EVALUATED"
  });

  assert.equal(result, null);
  assert.equal(error?.code, "AUDIT_WRITE_FAILED");

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);

  assert.equal(countEvent("MODEL_INFERENCE_STARTED"), 1);
  assert.equal(countEvent("MODEL_INFERENCE_COMPLETED"), 1);
  assert.equal(countEvent("QUERY_COMPLETED"), 0);

  assertAuditCorrelation(requestId);
});

// C12: Cannot call Bedrock when audit of cloud
// authorization failed.
test("C12: cloud approval audit failure blocks Bedrock", async () => {
  const { result, error, requestId } = await runCase({
    local: invalidAnswer,
    ragCloudEnabled: true,
    failOn: "CLOUD_FALLBACK_APPROVED"
  });

  assert.equal(result, null);
  assert.equal(error?.code, "AUDIT_WRITE_FAILED");

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);

  assert.equal(countEvent("QUERY_COMPLETED"), 0);

  assert.ok(auditEvents.some(event =>
    event.event === "ANSWER_EVALUATED" &&
    event.provider === "ollama" &&
    event.status === "rejected"
  ));

  assertAuditCorrelation(requestId);
});

// C13: Successful Ollama request has a full audit trail.
test("C13: successful Ollama audit correlation", async () => {
  const { result, error, requestId } = await runCase({
    local: validAnswer
  });

  assert.equal(error, null);
  assert.equal(result.success, true);
  assert.equal(result.provider, "ollama");

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);

  assert.equal(countEvent("QUERY_RECEIVED"), 1);
  assert.equal(countEvent("MODEL_INFERENCE_STARTED"), 1);
  assert.equal(countEvent("MODEL_INFERENCE_COMPLETED"), 1);
  assert.equal(countEvent("ANSWER_EVALUATED"), 1);
  assert.equal(countEvent("QUERY_COMPLETED"), 1);

  const evaluation = auditEvents.find(
    event => event.event === "ANSWER_EVALUATED"
  );

  assert.equal(evaluation.status, "accepted");
  assert.equal(evaluation.provider, "ollama");
  assert.equal(
    evaluation.details.factualVerification,
    false
  );

  const completion = auditEvents.find(
    event => event.event === "QUERY_COMPLETED"
  );

  assert.equal(completion.status, "success");
  assert.equal(
    completion.details.finalProvider,
    "ollama"
  );

  assertAuditCorrelation(requestId);
});

// C14: Escalated Bedrock request has an audit trail
// covering both model attempts.
test("C14: Bedrock fallback audit completeness", async () => {
  const { result, error, requestId } = await runCase({
    local: invalidAnswer,
    cloud: validAnswer,
    ragCloudEnabled: true
  });

  assert.equal(error, null);

  assert.equal(result.success, true);
  assert.equal(result.provider, "amazon-bedrock");
  assert.equal(result.escalated, true);

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 1);

  assert.equal(countEvent("QUERY_RECEIVED"), 1);
  assert.equal(countEvent("MODEL_INFERENCE_STARTED"), 2);
  assert.equal(countEvent("MODEL_INFERENCE_COMPLETED"), 2);
  assert.equal(countEvent("ANSWER_EVALUATED"), 2);
  assert.equal(countEvent("CLOUD_FALLBACK_APPROVED"), 1);
  assert.equal(countEvent("QUERY_COMPLETED"), 1);

  const evaluations = auditEvents.filter(
    event => event.event === "ANSWER_EVALUATED"
  );

  assert.equal(evaluations[0].provider, "ollama");
  assert.equal(evaluations[0].status, "rejected");

  assert.equal(
    evaluations[1].provider,
    "amazon-bedrock"
  );
  assert.equal(evaluations[1].status, "accepted");

  const completion = auditEvents.find(
    event => event.event === "QUERY_COMPLETED"
  );

  assert.equal(completion.status, "success");
  assert.equal(
    completion.details.finalProvider,
    "amazon-bedrock"
  );
  assert.equal(completion.details.escalated, true);
  assert.equal(completion.details.attemptCount, 2);

  assertAuditCorrelation(requestId);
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

