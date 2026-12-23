
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SendMessageCommand
} = require("@aws-sdk/client-sqs");

const {
  createSqsPublisherAdapter
} = require("../src/services/sqs-publisher.adapter");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "123456789012/hybrid-ai-document-processing";

const TIMEOUT_MS = 10000;

function testConfig() {
  return {
    enabled: true,
    region: "ap-south-1",
    queueUrl: QUEUE_URL,
    batchSize: 10,
    leaseSeconds: 120,
    maxAttempts: 5
  };
}

function validOutbox(overrides = {}) {
  return {
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    outboxId: "outbox-timeout-test-001",
    tenantId: "tenant-test-a",
    documentId: "document-test-001",
    documentChecksum: "a".repeat(64),
    requestId: "request-test-001",
    status: "pending",
    recoveryAuditStatus: "completed",
    leaseToken: "lease-test-001",
    leaseUntil: new Date(Date.now() + 600000),
    ...overrides
  };
}

function adapterFor(client) {
  return createSqsPublisherAdapter({
    config: testConfig(),
    client
  });
}

function verifyCommand(command) {
  assert.ok(command instanceof SendMessageCommand);
  assert.equal(command.input.QueueUrl, QUEUE_URL);
}

// C123 — AWS responds successfully before the timeout.
test("C123: successful response before deadline", async () => {
  let sendCalls = 0;

  const client = {
    async send(command, options) {
      sendCalls++;
      verifyCommand(command);

      assert.ok(options.abortSignal);
      assert.equal(options.abortSignal.aborted, false);

      return { MessageId: "mock-success-001" };
    }
  };

  const result = await adapterFor(client).publishOne(
    validOutbox()
  );

  assert.equal(sendCalls, 1);
  assert.equal(result.sqsMessageId, "mock-success-001");
});

// C124 — A hanging AWS request reacts to AbortSignal.
test("C124: timeout aborts a pending request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let sendCalls = 0;
  let capturedSignal;

  const client = {
    send(command, options) {
      sendCalls++;
      verifyCommand(command);

      capturedSignal = options.abortSignal;

      return new Promise((resolve, reject) => {
        capturedSignal.addEventListener(
          "abort",
          () => reject(new Error("AbortError")),
          { once: true }
        );
      });
    }
  };

  try {
    const pending = adapterFor(client).publishOne(
      validOutbox()
    );

    assert.equal(sendCalls, 1);
    assert.equal(capturedSignal.aborted, false);

    t.mock.timers.tick(TIMEOUT_MS);

    await assert.rejects(
      pending,
      error => {
        assert.equal(error.message, "SQS_SEND_TIMEOUT");
        assert.equal(error.code, "SQS_SEND_TIMEOUT");
        return true;
      }
    );

    assert.equal(capturedSignal.aborted, true);
  } finally {
    t.mock.timers.reset();
  }
});

// C125 — Even an abort-ignoring mock cannot turn
// a late result into successful publication.
test("C125: late AWS success is rejected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let resolveSend;
  let capturedSignal;

  const client = {
    send(command, options) {
      verifyCommand(command);
      capturedSignal = options.abortSignal;

      return new Promise(resolve => {
        resolveSend = resolve;
      });
    }
  };

  try {
    const pending = adapterFor(client).publishOne(
      validOutbox()
    );

    assert.equal(typeof resolveSend, "function");

    t.mock.timers.tick(TIMEOUT_MS);

    assert.equal(capturedSignal.aborted, true);

    // The fake client intentionally ignores cancellation.
    resolveSend({
      MessageId: "mock-too-late-001"
    });

    await assert.rejects(
      pending,
      /SQS_SEND_TIMEOUT/
    );
  } finally {
    t.mock.timers.reset();
  }
});

// C126 — Genuine AWS errors must not be
// incorrectly converted into timeout errors.
test("C126: immediate AWS error is preserved", async () => {
  const awsError = new Error("SIMULATED_ACCESS_DENIED");
  awsError.name = "AccessDenied";

  const client = {
    async send(command) {
      verifyCommand(command);
      throw awsError;
    }
  };

  await assert.rejects(
    adapterFor(client).publishOne(validOutbox()),
    error => {
      assert.strictEqual(error, awsError);
      assert.equal(error.name, "AccessDenied");
      return true;
    }
  );
});

// C127 — The AWS client may reject after it
// receives the abort signal.
test("C127: abort-related rejection remains a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let capturedSignal;

  const client = {
    send(command, options) {
      verifyCommand(command);
      capturedSignal = options.abortSignal;

      return new Promise((resolve, reject) => {
        capturedSignal.addEventListener(
          "abort",
          () => {
            queueMicrotask(() => {
              reject(new Error("REQUEST_CANCELLED"));
            });
          },
          { once: true }
        );
      });
    }
  };

  try {
    const pending = adapterFor(client).publishOne(
      validOutbox()
    );

    t.mock.timers.tick(TIMEOUT_MS);

    await assert.rejects(
      pending,
      error => {
        assert.equal(error.code, "SQS_SEND_TIMEOUT");
        assert.equal(error.message, "SQS_SEND_TIMEOUT");
        assert.equal(
          error.cause?.message,
          "REQUEST_CANCELLED"
        );
        return true;
      }
    );

    assert.equal(capturedSignal.aborted, true);
  } finally {
    t.mock.timers.reset();
  }
});

// C128 — Invalid messages never reach the AWS client.
test("C128: invalid payload cannot start AWS send", async () => {
  let sendCalls = 0;

  const client = {
    async send() {
      sendCalls++;
      return { MessageId: "should-not-send" };
    }
  };

  const adapter = adapterFor(client);

  await assert.rejects(
    adapter.publishOne(
      validOutbox({ tenantId: "" })
    ),
    /TENANT_ID_REQUIRED/
  );

  await assert.rejects(
    adapter.publishOne(
      validOutbox({ documentChecksum: "bad-checksum" })
    ),
    /INVALID_DOCUMENT_CHECKSUM/
  );

  await assert.rejects(
    adapter.publishOne(
      validOutbox({
        recoveryAuditStatus: "pending"
      })
    ),
    /OUTBOX_NOT_READY_FOR_PUBLICATION/
  );

  assert.equal(sendCalls, 0);
});

