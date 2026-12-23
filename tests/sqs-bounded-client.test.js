
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  SendMessageCommand
} = require("@aws-sdk/client-sqs");

const {
  createBoundedSqsClient
} = require("../src/services/sqs-bounded-client");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "123456789012/hybrid-ai-document-processing";

const TEST_TIMEOUTS = {
  receiveMs: 1100,
  deleteMs: 1000,
  visibilityMs: 1000
};

test("C207: successful receive completes", async () => {
  let calls = 0;

  const bounded = createBoundedSqsClient({
    client: {
      async send(command, options) {
        calls++;

        assert.ok(
          command instanceof ReceiveMessageCommand
        );
        assert.equal(options.abortSignal.aborted, false);

        return { Messages: [] };
      }
    },
    timeouts: TEST_TIMEOUTS
  });

  const result = await bounded.send(
    new ReceiveMessageCommand({
      QueueUrl: QUEUE_URL,
      WaitTimeSeconds: 0
    })
  );

  assert.deepEqual(result.Messages, []);
  assert.equal(calls, 1);
});

test("C208: hanging receive aborts", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout"]
  });

  let signal;

  const bounded = createBoundedSqsClient({
    client: {
      send(command, options) {
        signal = options.abortSignal;

        return new Promise(() => {});
      }
    },
    timeouts: TEST_TIMEOUTS
  });

  try {
    const pending = bounded.send(
      new ReceiveMessageCommand({
        QueueUrl: QUEUE_URL,
        WaitTimeSeconds: 0
      })
    );

    // Allow the request microtask to start.
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(signal);

    t.mock.timers.tick(1100);

    await assert.rejects(
      pending,
      error => {
        assert.equal(
          error.code,
          "SQS_REQUEST_TIMEOUT"
        );
        return true;
      }
    );

    assert.equal(signal.aborted, true);
  } finally {
    t.mock.timers.reset();
  }
});

test("C209: late delete response is not accepted", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout"]
  });

  let resolveDelete;
  let signal;

  const bounded = createBoundedSqsClient({
    client: {
      send(command, options) {
        signal = options.abortSignal;

        return new Promise(resolve => {
          resolveDelete = resolve;
        });
      }
    },
    timeouts: TEST_TIMEOUTS
  });

  try {
    const pending = bounded.send(
      new DeleteMessageCommand({
        QueueUrl: QUEUE_URL,
        ReceiptHandle: "test-receipt"
      })
    );

    await Promise.resolve();
    await Promise.resolve();

    t.mock.timers.tick(1000);

    await assert.rejects(
      pending,
      /SQS_REQUEST_TIMEOUT/
    );

    assert.equal(signal.aborted, true);

    // Simulate a client that ignores cancellation.
    resolveDelete({});
    await Promise.resolve();
  } finally {
    t.mock.timers.reset();
  }
});

test("C210: visibility errors are preserved", async () => {
  const original = new Error("MOCK_ACCESS_DENIED");

  const bounded = createBoundedSqsClient({
    client: {
      async send() {
        throw original;
      }
    },
    timeouts: TEST_TIMEOUTS
  });

  await assert.rejects(
    bounded.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: QUEUE_URL,
        ReceiptHandle: "test-receipt",
        VisibilityTimeout: 120
      })
    ),
    error => error === original
  );
});

test("C211: unsupported commands cannot be sent", async () => {
  let calls = 0;

  const bounded = createBoundedSqsClient({
    client: {
      async send() {
        calls++;
      }
    },
    timeouts: TEST_TIMEOUTS
  });

  await assert.rejects(
    bounded.send(
      new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: "{}"
      })
    ),
    /SQS_COMMAND_NOT_ALLOWED/
  );

  assert.equal(calls, 0);
});

test("C212: invalid timeout configuration fails", () => {
  assert.throws(
    () => createBoundedSqsClient({
      client: { async send() {} },
      timeouts: {
        receiveMs: 500,
        deleteMs: 1000,
        visibilityMs: 1000
      }
    }),
    /SQS_TIMEOUT_CONFIG_INVALID/
  );
});

