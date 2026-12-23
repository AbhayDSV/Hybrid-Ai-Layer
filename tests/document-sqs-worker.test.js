
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentSqsWorkerService
} = require("../src/services/document-sqs-worker.service");

const checksum = "a".repeat(64);

function payload(overrides = {}) {
  return {
    schemaVersion: 1,
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    tenantId: "tenant-test",
    documentId: "document-001",
    outboxId: "outbox-001",
    requestId: "request-001",
    documentChecksum: checksum,
    ...overrides
  };
}

function message(overrides = {}) {
  return {
    MessageId: "sqs-message-001",
    Body: JSON.stringify(payload(overrides))
  };
}

function createFixture({
  documentStatus = "uploaded",
  documentOverrides = {},
  processResult = { status: "processed" },
  processingError = null
} = {}) {
  const calls = {
    get: [],
    process: []
  };

  const worker = createDocumentSqsWorkerService({
    async getDocumentFn(tenantId, documentId) {
      calls.get.push({ tenantId, documentId });

      return {
        tenantId,
        documentId,
        checksumSha256: checksum,
        status: documentStatus,
        ...documentOverrides
      };
    },

    async processDocumentFn(args) {
      calls.process.push(args);

      if (processingError) {
        throw processingError;
      }

      return processResult;
    }
  });

  return { worker, calls };
}

// C129: Valid message triggers the existing processor.
test("C129: valid message processes document", async () => {
  const { worker, calls } = createFixture();

  const result = await worker.handleMessage(message());

  assert.equal(result.status, "processed");
  assert.equal(calls.get.length, 1);
  assert.equal(calls.process.length, 1);

  assert.deepEqual(calls.process[0], {
    tenantId: "tenant-test",
    documentId: "document-001",
    requestId: "request-001"
  });
});

// C130: Duplicate delivery skips completed documents.
test("C130: processed document is not processed again", async () => {
  const { worker, calls } = createFixture({
    documentStatus: "processed"
  });

  const result = await worker.handleMessage(message());

  assert.equal(result.status, "already_processed");
  assert.equal(calls.process.length, 0);
});

// C131: Cross-tenant document identity is rejected.
test("C131: tenant mismatch blocks processing", async () => {
  const { worker, calls } = createFixture({
    documentOverrides: {
      tenantId: "another-tenant"
    }
  });

  await assert.rejects(
    worker.handleMessage(message()),
    /WORKER_DOCUMENT_IDENTITY_MISMATCH/
  );

  assert.equal(calls.process.length, 0);
});

// C132: Document checksum must match.
test("C132: checksum mismatch blocks processing", async () => {
  const { worker, calls } = createFixture({
    documentOverrides: {
      checksumSha256: "b".repeat(64)
    }
  });

  await assert.rejects(
    worker.handleMessage(message()),
    /WORKER_DOCUMENT_CHECKSUM_MISMATCH/
  );

  assert.equal(calls.process.length, 0);
});

// C133: Concurrent processing must not be duplicated.
test("C133: processing document is deferred", async () => {
  const { worker, calls } = createFixture({
    documentStatus: "processing"
  });

  await assert.rejects(
    worker.handleMessage(message()),
    /WORKER_DOCUMENT_PROCESSING_IN_PROGRESS/
  );

  assert.equal(calls.process.length, 0);
});

// C134: Failed processing propagates to consumer.
test("C134: processor failure propagates", async () => {
  const failure = new Error("SIMULATED_EMBEDDING_FAILURE");

  const { worker, calls } = createFixture({
    processingError: failure
  });

  await assert.rejects(
    worker.handleMessage(message()),
    error => error === failure
  );

  assert.equal(calls.process.length, 1);
});

// C135: Invalid messages are rejected before DB access.
test("C135: invalid message is rejected", async () => {
  const { worker, calls } = createFixture();

  await assert.rejects(
    worker.handleMessage({
      Body: "{invalid-json"
    }),
    /SQS_MESSAGE_INVALID_JSON/
  );

  await assert.rejects(
    worker.handleMessage(
      message({ documentChecksum: "invalid" })
    ),
    /SQS_MESSAGE_CHECKSUM_INVALID/
  );

  assert.equal(calls.get.length, 0);
  assert.equal(calls.process.length, 0);
});

// C136: Invalid processing result is not acknowledged.
test("C136: unconfirmed processing is rejected", async () => {
  const { worker } = createFixture({
    processResult: { status: "pending" }
  });

  await assert.rejects(
    worker.handleMessage(message()),
    /WORKER_PROCESSING_NOT_CONFIRMED/
  );
});

