
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const {
  getConsumerConfig,
  createDocumentSqsConsumerService
} = require("../src/services/document-sqs-consumer.service");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

const message = {
  MessageId: "mock-sqs-message-001",
  ReceiptHandle: "mock-receipt-001",
  Body: "{}"
};

function config(overrides = {}) {
  return {
    enabled: true,
    region: "ap-south-1",
    queueUrl: QUEUE_URL,
    visibilitySeconds: 120,
    heartbeatMs: 30000,
    waitTimeSeconds: 0,
    ...overrides
  };
}

function fixture({
  messages = [message],
  workerStatus = "processed",
  workerError = null,
  sendError = null,
  workerPromise = null
} = {}) {
  const calls = [];
  let intervalCallback = null;
  let cleared = false;

  const client = {
    async send(command) {
      calls.push(command);

      if (sendError && sendError(command)) {
        throw new Error("MOCK_SQS_ERROR");
      }

      if (command instanceof ReceiveMessageCommand) {
        return { Messages: messages };
      }

      return {};
    }
  };

  const worker = {
    async handleMessage(received) {
      assert.equal(received.ReceiptHandle, message.ReceiptHandle);

      if (workerPromise) {
        return workerPromise;
      }

      if (workerError) {
        throw workerError;
      }

      return { status: workerStatus };
    }
  };

  const timers = {
    setInterval(fn) {
      intervalCallback = fn;
      return 1;
    },
    clearInterval() {
      cleared = true;
    }
  };

  const consumer = createDocumentSqsConsumerService({
    client,
    worker,
    config: config(),
    timers
  });

  return {
    consumer,
    calls,
    tick: () => intervalCallback?.(),
    wasCleared: () => cleared
  };
}

// C137: Disabled by default.
test("C137: consumer remains disabled", () => {
  assert.equal(
    getConsumerConfig({
      AWS_REGION: "ap-south-1",
      SQS_DOCUMENT_PROCESSING_QUEUE_URL: QUEUE_URL
    }).enabled,
    false
  );

  assert.throws(
    () => createDocumentSqsConsumerService({
      config: config({ enabled: false })
    }),
    /SQS_CONSUMER_DISABLED/
  );
});

// C138: Invalid destination is rejected.
test("C138: invalid region and queue are rejected", () => {
  const fakeClient = { async send() {} };
  const fakeWorker = { async handleMessage() {} };

  for (const invalid of [
    { region: "us-east-1" },
    { queueUrl: "https://example.com/queue" }
  ]) {
    assert.throws(
      () => createDocumentSqsConsumerService({
        client: fakeClient,
        worker: fakeWorker,
        config: config(invalid)
      }),
      /SQS_CONSUMER_CONFIG_INVALID/
    );
  }
});

// C139: Empty queue is safe.
test("C139: empty queue returns idle", async () => {
  const fake = fixture({ messages: [] });

  const result = await fake.consumer.pollOnce();

  assert.equal(result.status, "idle");
  assert.equal(
    fake.calls.filter(
      c => c instanceof DeleteMessageCommand
    ).length,
    0
  );
});

// C140: Successful worker result deletes message.
test("C140: successful processing acknowledges message", async () => {
  const fake = fixture();

  const result = await fake.consumer.pollOnce();

  assert.equal(result.status, "acknowledged");
  assert.equal(result.workerStatus, "processed");

  assert.ok(
    fake.calls[0] instanceof ReceiveMessageCommand
  );
  assert.ok(
    fake.calls[1] instanceof DeleteMessageCommand
  );
  assert.equal(fake.wasCleared(), true);
});

// C141: Duplicate completion is acknowledged.
test("C141: already-processed document is acknowledged", async () => {
  const fake = fixture({
    workerStatus: "already_processed"
  });

  const result = await fake.consumer.pollOnce();

  assert.equal(result.workerStatus, "already_processed");
  assert.equal(
    fake.calls.filter(
      c => c instanceof DeleteMessageCommand
    ).length,
    1
  );
});

// C142: Failure must not delete the message.
test("C142: worker failure preserves SQS message", async () => {
  const error = new Error("DOCUMENT_PROCESSING_FAILED");

  const fake = fixture({
    workerError: error
  });

  await assert.rejects(
    fake.consumer.pollOnce(),
    e => e === error
  );

  assert.equal(
    fake.calls.filter(
      c => c instanceof DeleteMessageCommand
    ).length,
    0
  );
  assert.equal(fake.wasCleared(), true);
});

// C143: Long-running processing extends visibility.
test("C143: heartbeat extends message visibility", async () => {
  let completeProcessing;

  const pendingProcessing = new Promise(resolve => {
    completeProcessing = resolve;
  });

  const fake = fixture({
    workerPromise: pendingProcessing
  });

  const pending = fake.consumer.pollOnce();

  // Allow the mocked ReceiveMessage to complete.
  await Promise.resolve();
  await Promise.resolve();

  fake.tick();

  // Let the mocked visibility extension settle.
  await Promise.resolve();
  await Promise.resolve();

  completeProcessing({ status: "processed" });

  const result = await pending;

  assert.equal(result.status, "acknowledged");

  assert.equal(
    fake.calls.filter(
      c => c instanceof ChangeMessageVisibilityCommand
    ).length,
    1
  );

  assert.equal(
    fake.calls.filter(
      c => c instanceof DeleteMessageCommand
    ).length,
    1
  );
});

// C144: Visibility extension failure prevents delete.
test("C144: heartbeat failure blocks acknowledgement", async () => {
  let completeProcessing;

  const pendingProcessing = new Promise(resolve => {
    completeProcessing = resolve;
  });

  const fake = fixture({
    workerPromise: pendingProcessing,
    sendError: command =>
      command instanceof ChangeMessageVisibilityCommand
  });

  const pending = fake.consumer.pollOnce();

  await Promise.resolve();
  await Promise.resolve();

  fake.tick();

  await Promise.resolve();
  await Promise.resolve();

  completeProcessing({ status: "processed" });

  await assert.rejects(
    pending,
    /SQS_VISIBILITY_RENEWAL_FAILED/
  );

  assert.equal(
    fake.calls.filter(
      c => c instanceof DeleteMessageCommand
    ).length,
    0
  );
});

