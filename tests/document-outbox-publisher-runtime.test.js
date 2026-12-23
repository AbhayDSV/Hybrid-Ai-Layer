
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SendMessageCommand
} = require("@aws-sdk/client-sqs");

const {
  createDocumentOutboxPublisherRuntime
} = require("../src/runtime/document-outbox-publisher.runtime");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

  
const NOW = new Date("2026-10-29T10:00:00.000Z");

function testConfig(overrides = {}) {
  return {
    enabled: true,
    region: "ap-south-1",
    queueUrl: QUEUE_URL,
    batchSize: 10,
    leaseSeconds: 120,
    maxAttempts: 5,
    ...overrides
  };
}

function createFakeDependencies() {
  const calls = {
    collection: [],
    claim: [],
    verify: [],
    update: [],
    send: []
  };

  const record = {
    tenantId: "tenant-test",
    outboxId: "outbox-test-001",
    documentId: "document-test-001",
    documentChecksum: "a".repeat(64),
    requestId: "request-test-001",
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    status: "pending",
    recoveryAuditStatus: "completed",
    attempts: 0,
    nextAttemptAt: NOW,
    leaseUntil: null,
    leaseToken: null,
    createdAt: NOW
  };

  const collection = {
    async findOneAndUpdate(query, update, options) {
      calls.claim.push({ query, update, options });

      if (
        record.status !== "pending" ||
        record.attempts !== 0 ||
        record.leaseUntil !== null ||
        query.tenantId !== record.tenantId
      ) {
        return null;
      }

      Object.assign(record, update.$set);
      record.attempts += update.$inc.attempts;

      return { ...record };
    },

    async findOne(query) {
      calls.verify.push(query);


      console.log("C122_LEASE_VERIFICATION", {
  recordLeaseToken: record.leaseToken,
  expectedLeaseToken: query.leaseToken,
  recordLeaseUntil: record.leaseUntil,
  expectedMinimumLease: query.leaseUntil?.$gt,
  recordAttempts: record.attempts,
  expectedAttempts: query.attempts,
  recordStatus: record.status,
  expectedStatus: query.status,
  recordRecoveryAuditStatus: record.recoveryAuditStatus,
  expectedRecoveryAuditStatus:
    query.recoveryAuditStatus
});

      if (
        query.tenantId !== record.tenantId ||
        query.outboxId !== record.outboxId ||
        query.leaseToken !== record.leaseToken ||
        query.attempts !== record.attempts ||
        query.status !== record.status ||
        query.recoveryAuditStatus !==
          record.recoveryAuditStatus ||
        !(record.leaseUntil > query.leaseUntil.$gt)
      ) {
        return null;
      }

      return { ...record };
    },

    async updateOne(query, update) {
      calls.update.push({ query, update });

      console.log("C122_RETRY_DETAILS", {
  query,
  update: JSON.stringify(update, (key, value) => {
    if (/token|secret|credential|key/i.test(key)) {
      return "[REDACTED]";
    }
    return value;
  }, 2)
});

      if (
        query.tenantId !== record.tenantId ||
        query.outboxId !== record.outboxId ||
        query.leaseToken !== record.leaseToken ||
        query.status !== record.status ||
        !(record.leaseUntil > query.leaseUntil.$gt)
      ) {
        return { matchedCount: 0, modifiedCount: 0 };
      }

      Object.assign(record, update.$set);

      for (const field of Object.keys(update.$unset || {})) {
        delete record[field];
      }

      return { matchedCount: 1, modifiedCount: 1 };
    }
  };

  const db = {
    collection(name) {
      calls.collection.push(name);

      assert.equal(
        name,
        "document_processing_outbox"
      );

      return collection;
    }
  };

  // No AWS SDK client is constructed by this test.
  // Every send remains inside this in-memory object.
  const sqsClient = {
    async send(command) {
      calls.send.push(command);

      assert.ok(command instanceof SendMessageCommand);

      return {
        MessageId: "mock-message-001"
      };
    }
  };

  return {
    db,
    sqsClient,
    calls,
    record
  };
}

function createRuntime(dependencies, config = testConfig()) {
  return createDocumentOutboxPublisherRuntime({
    ...dependencies,
    config,
    clock: () => new Date(NOW)
  });
}

// C117: Publisher disabled.
test("C117: disabled publisher rejects initialization", () => {
  const fake = createFakeDependencies();

  assert.throws(
    () => createRuntime(fake, testConfig({
      enabled: false
    })),
    /SQS_PUBLISHER_DISABLED/
  );

  assert.equal(fake.calls.send.length, 0);
});

// C118: MongoDB dependency required.
test("C118: missing MongoDB connection is rejected", () => {
  const fake = createFakeDependencies();

  assert.throws(
    () => createRuntime({
      db: null,
      sqsClient: fake.sqsClient
    }),
    /MONGODB_CONNECTION_REQUIRED/
  );

  assert.equal(fake.calls.send.length, 0);
});

// C119: SQS client required.
test("C119: missing SQS client is rejected", () => {
  const fake = createFakeDependencies();

  assert.throws(
    () => createRuntime({
      db: fake.db,
      sqsClient: null
    }),
    /SQS_CLIENT_REQUIRED/
  );

  assert.equal(fake.calls.send.length, 0);
});

// C120: Only the approved Mumbai queue is allowed.
test("C120: invalid region or queue is rejected", () => {
  const fake = createFakeDependencies();

  assert.throws(
    () => createRuntime(
      fake,
      testConfig({ region: "us-east-1" })
    ),
    /SQS_PUBLISHER_REGION_NOT_ALLOWED/
  );

  assert.throws(
    () => createRuntime(
      fake,
      testConfig({
        queueUrl:
          "https://sqs.ap-south-1.amazonaws.com/" +
          "123456789012/other-queue"
      })
    ),
    /SQS_PUBLISHER_QUEUE_URL_INVALID/
  );

  assert.equal(fake.calls.send.length, 0);
});

// C121: Building runtime does not publish or claim.
test("C121: runtime initialization has no side effects", () => {
  const fake = createFakeDependencies();

  const runtime = createRuntime(fake);

  assert.equal(
    typeof runtime.publishOnePending,
    "function"
  );

  assert.equal(runtime.config.region, "ap-south-1");
  assert.equal(
    runtime.config.queueName,
    "hybrid-ai-document-processing"
  );
  assert.equal(runtime.config.batchSize, 10);

  assert.equal(fake.calls.claim.length, 0);
  assert.equal(fake.calls.verify.length, 0);
  assert.equal(fake.calls.update.length, 0);
  assert.equal(fake.calls.send.length, 0);
});

// C122: Explicit invocation connects all mocked
// components and completes a successful dispatch.
test("C122: runtime publishes through mock dependencies", async () => {
  const fake = createFakeDependencies();

  const runtime = createRuntime(fake);

  const result = await runtime.publishOnePending({
    tenantId: "tenant-test"
  });


  console.log("C122_DEBUG", {
  result,

  claimCount: fake.calls.claim.length,
  verifyCount: fake.calls.verify.length,
  sendCount: fake.calls.send.length,
  updateCount: fake.calls.update.length,

  claimQuery: fake.calls.claim[0]?.query,
  verifyQuery: fake.calls.verify[0],
  updateQuery: fake.calls.update[0]?.query,

  recordStatus: fake.record.status,
  recordAttempts: fake.record.attempts,

  leaseUntil: fake.record.leaseUntil,
  leaseTokenPresent: Boolean(fake.record.leaseToken)
});

  assert.equal(result.status, "dispatched");
  assert.equal(result.tenantId, "tenant-test");
  assert.equal(result.outboxId, "outbox-test-001");
  assert.equal(result.sqsMessageId, "mock-message-001");

  assert.equal(fake.calls.claim.length, 1);
  assert.equal(fake.calls.verify.length, 1);
  assert.equal(fake.calls.send.length, 1);
  assert.equal(fake.calls.update.length, 1);

  const body = JSON.parse(
    fake.calls.send[0].input.MessageBody
  );

  assert.equal(
    fake.calls.send[0].input.QueueUrl,
    QUEUE_URL
  );

  assert.equal(body.schemaVersion, 1);
  assert.equal(body.tenantId, "tenant-test");
  assert.equal(body.outboxId, "outbox-test-001");
  assert.equal(body.documentId, "document-test-001");
  assert.equal(body.requestId, "request-test-001");

  // Internal lease information stays out of SQS.
  assert.equal(body.leaseToken, undefined);
  assert.equal(body.leaseUntil, undefined);

  assert.equal(fake.record.status, "dispatched");
  assert.equal(fake.record.attempts, 1);
  assert.equal(fake.record.leaseToken, undefined);
  assert.equal(fake.record.leaseUntil, undefined);

  // A second call cannot dispatch the same record.
  const second = await runtime.publishOnePending({
    tenantId: "tenant-test"
  });

  assert.equal(second.status, "idle");
  assert.equal(fake.calls.send.length, 1);
});

