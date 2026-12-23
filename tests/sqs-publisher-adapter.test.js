
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSqsPublisherAdapter
} = require("../src/services/sqs-publisher.adapter");

const {
  SendMessageCommand
} = require("@aws-sdk/client-sqs");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "123456789012/hybrid-ai-document-processing";

// Synthetic configuration for dependency-injected tests.
// This does NOT change process.env or enable real publishing.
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

function validOutbox(overrides = {}) {
  return {
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    outboxId: "outbox-test-001",
    tenantId: "tenant-test-a",
    documentId: "document-test-001",
    documentChecksum: "A".repeat(64),
    requestId: "original-request-001",
    status: "pending",
    recoveryAuditStatus: "completed",
    leaseToken: "test-lease-token",
    leaseUntil: new Date(Date.now() + 600000),
    ...overrides
  };
}

function createMockClient({
  messageId = "mock-sqs-message-001",
  error = null
} = {}) {
  const calls = [];

  return {
    calls,

    async send(command) {
      calls.push(command);

      assert.ok(
        command instanceof SendMessageCommand,
        "Expected AWS SendMessageCommand"
      );

      if (error) {
        throw error;
      }

      return {
        MessageId: messageId
      };
    }
  };
}

function createAdapter(mockClient, overrides = {}) {
  return createSqsPublisherAdapter({
    config: testConfig(overrides),
    client: mockClient
  });
}

// C98 — Valid document-processing message.
test("C98: valid outbox publishes using mock SQS", async () => {
  const mock = createMockClient();
  const adapter = createAdapter(mock);

  const result = await adapter.publishOne(validOutbox());

  assert.equal(mock.calls.length, 1);

  const command = mock.calls[0];
  const input = command.input;
  const body = JSON.parse(input.MessageBody);

  assert.equal(input.QueueUrl, QUEUE_URL);
  assert.equal(body.schemaVersion, 1);

  assert.equal(
    body.eventType,
    "DOCUMENT_PROCESSING_REQUESTED"
  );

  assert.equal(body.outboxId, "outbox-test-001");
  assert.equal(body.tenantId, "tenant-test-a");
  assert.equal(body.documentId, "document-test-001");
  assert.equal(body.requestId, "original-request-001");

  assert.equal(body.documentChecksum, "a".repeat(64));

  assert.equal(
    input.MessageAttributes.eventType.StringValue,
    "DOCUMENT_PROCESSING_REQUESTED"
  );

  // Lease tokens must never be included in SQS messages.
  assert.equal(body.leaseToken, undefined);
  assert.equal(body.leaseUntil, undefined);

  assert.deepEqual(result, {
    outboxId: "outbox-test-001",
    tenantId: "tenant-test-a",
    sqsMessageId: "mock-sqs-message-001"
  });
});

// C99 — Stable identity on repeated publication.
// Standard SQS permits duplicates; consumers must deduplicate.
test("C99: retries preserve outbox message identity", async () => {
  const mock = createMockClient();
  const adapter = createAdapter(mock);

  const outbox = validOutbox();

  await adapter.publishOne(outbox);
  await adapter.publishOne(outbox);

  assert.equal(mock.calls.length, 2);

  const first = JSON.parse(
    mock.calls[0].input.MessageBody
  );

  const second = JSON.parse(
    mock.calls[1].input.MessageBody
  );

  assert.deepEqual(first, second);

  assert.equal(first.outboxId, "outbox-test-001");
  assert.equal(first.requestId, "original-request-001");
});

// C100 — Invalid messages never reach SQS.
test("C100: invalid outbox fields block publishing", async () => {
  const mock = createMockClient();
  const adapter = createAdapter(mock);

  const invalidCases = [
    {
      outbox: validOutbox({ tenantId: "" }),
      error: /TENANT_ID_REQUIRED/
    },
    {
      outbox: validOutbox({ documentId: "" }),
      error: /DOCUMENT_ID_REQUIRED/
    },
    {
      outbox: validOutbox({ outboxId: "" }),
      error: /OUTBOX_ID_REQUIRED/
    },
    {
      outbox: validOutbox({ requestId: "" }),
      error: /REQUEST_ID_REQUIRED/
    },
    {
      outbox: validOutbox({
        documentChecksum: "invalid"
      }),
      error: /INVALID_DOCUMENT_CHECKSUM/
    },
    {
      outbox: validOutbox({
        eventType: "UNEXPECTED_EVENT"
      }),
      error: /UNSUPPORTED_OUTBOX_EVENT/
    }
  ];

  for (const item of invalidCases) {
    await assert.rejects(
      adapter.publishOne(item.outbox),
      item.error
    );
  }

  assert.equal(mock.calls.length, 0);
});

// C101 — Audit and lease safety requirements.
test("C101: incomplete audit or invalid lease blocks send", async () => {
  const mock = createMockClient();
  const adapter = createAdapter(mock);

  await assert.rejects(
    adapter.publishOne(
      validOutbox({
        recoveryAuditStatus: "pending"
      })
    ),
    /OUTBOX_NOT_READY_FOR_PUBLICATION/
  );

  await assert.rejects(
    adapter.publishOne(
      validOutbox({
        status: "dispatched"
      })
    ),
    /OUTBOX_NOT_READY_FOR_PUBLICATION/
  );

  await assert.rejects(
    adapter.publishOne(
      validOutbox({
        leaseToken: ""
      })
    ),
    /OUTBOX_ACTIVE_LEASE_REQUIRED/
  );

  await assert.rejects(
    adapter.publishOne(
      validOutbox({
        leaseUntil: new Date(Date.now() - 60000)
      })
    ),
    /OUTBOX_ACTIVE_LEASE_REQUIRED/
  );

  assert.equal(mock.calls.length, 0);
});

// C102 — AWS errors propagate to orchestration layer.
// The adapter must not silently claim success.
test("C102: simulated SQS failure propagates", async () => {
  const mock = createMockClient({
    error: new Error("SIMULATED_SQS_FAILURE")
  });

  const adapter = createAdapter(mock);

  await assert.rejects(
    adapter.publishOne(validOutbox()),
    /SIMULATED_SQS_FAILURE/
  );

  assert.equal(mock.calls.length, 1);
});

// C103 — Missing AWS message ID is not success.
test("C103: missing SQS MessageId is rejected", async () => {
  const mock = createMockClient({
    messageId: undefined
  });

  // Override explicitly because the mock has a default ID.
  mock.send = async function(command) {
    mock.calls.push(command);
    return {};
  };

  const adapter = createAdapter(mock);

  await assert.rejects(
    adapter.publishOne(validOutbox()),
    /SQS_MESSAGE_ID_MISSING/
  );

  assert.equal(mock.calls.length, 1);
});

// C104 — Disabled publisher cannot be initialized.
test("C104: disabled publisher is rejected", () => {
  const mock = createMockClient();

  assert.throws(
    () => createAdapter(mock, {
      enabled: false
    }),
    /SQS_PUBLISHER_DISABLED/
  );

  assert.equal(mock.calls.length, 0);
});

// C105 — Wrong region and queue cannot be used.
test("C105: invalid AWS destination is rejected", () => {
  const mock = createMockClient();

  assert.throws(
    () => createAdapter(mock, {
      region: "us-east-1"
    }),
    /SQS_PUBLISHER_CONFIG_INVALID/
  );

  assert.throws(
    () => createAdapter(mock, {
      queueUrl:
        "https://sqs.ap-south-1.amazonaws.com/" +
        "123456789012/unexpected-queue"
    }),
    /SQS_PUBLISHER_QUEUE_URL_INVALID/
  );

  assert.throws(
    () => createAdapter(mock, {
      queueUrl:
        "http://sqs.ap-south-1.amazonaws.com/" +
        "123456789012/hybrid-ai-document-processing"
    }),
    /SQS_PUBLISHER_QUEUE_URL_INVALID/
  );

  assert.equal(mock.calls.length, 0);
});

