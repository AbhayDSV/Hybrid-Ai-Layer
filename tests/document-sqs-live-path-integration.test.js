
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const {
  createDocumentSqsConsumerService
} = require("../src/services/document-sqs-consumer.service");

const {
  createDocumentSqsWorkerService
} = require("../src/services/document-sqs-worker.service");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

const CHECKSUM = "a".repeat(64);

const message = {
  MessageId: "test-message",
  ReceiptHandle: "test-receipt",
  Body: JSON.stringify({
    schemaVersion: 1,
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    tenantId: "test-tenant",
    documentId: "test-document",
    outboxId: "test-outbox",
    requestId: "test-request",
    documentChecksum: CHECKSUM
  })
};

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });

  return { promise, resolve, reject };
}

function fixture({
  documentStatus = "uploaded",
  processFn = async () => ({
    status: "processed"
  }),
  visibilityError = null,
  deleteError = null
} = {}) {
  const calls = {
    process: [],
    send: [],
    lookup: 0,
    delete: 0,
    visibility: 0
  };

 
const timers = {
  heartbeat: null,
  deadline: null,

  setInterval: fn => {
    timers.heartbeat = fn;
    return 1;
  },

  clearInterval: () => {
    timers.heartbeat = null;
  },

  setTimeout: fn => {
    timers.deadline = fn;
    return 2;
  },

  clearTimeout: () => {
    timers.deadline = null;
  }
};


  const client = {
    async send(command) {
      calls.send.push(command);

      if (command instanceof ReceiveMessageCommand) {
        return {
          Messages: [message]
        };
      }

      if (
        command instanceof
        ChangeMessageVisibilityCommand
      ) {
        calls.visibility++;

        if (visibilityError) {
          throw visibilityError;
        }

        return {};
      }

      if (command instanceof DeleteMessageCommand) {
        calls.delete++;

        if (deleteError) {
          throw deleteError;
        }

        return {};
      }

      throw new Error("UNEXPECTED_SQS_COMMAND");
    }
  };

  const worker = createDocumentSqsWorkerService({
    getDocumentFn: async () => {
      calls.lookup++;

      return {
        tenantId: "test-tenant",
        documentId: "test-document",
        checksumSha256: CHECKSUM,
        status: documentStatus
      };
    },

    processDocumentFn: async args => {
      calls.process.push(args);

      return processFn(args);
    }
  });

  const consumer = createDocumentSqsConsumerService({
    client,
    worker,
    timers,

    config: {
      enabled: true,

      // Only this mocked consumer instance is enabled.
      // No live SQS runtime is started.
      region: "ap-south-1",
      queueUrl: QUEUE_URL,
      visibilitySeconds: 120,
      heartbeatMs: 30000,
      waitTimeSeconds: 0,
      maxProcessingMs: 480000
    }
  });

  return {
    consumer,
    calls,
    timers
  };
}

async function flush() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}

test(
  "C236: actual consumer forwards AbortSignal to processor",
  async () => {
    const f = fixture();

    const result = await f.consumer.pollOnce();

    assert.equal(result.status, "acknowledged");
    assert.equal(f.calls.process.length, 1);

    assert.ok(
      f.calls.process[0].signal instanceof AbortSignal
    );

    assert.equal(f.calls.delete, 1);
  }
);

test(
  "C237: already-processed redelivery is acknowledged without processing",
  async () => {
    const f = fixture({
      documentStatus: "processed"
    });

    const result = await f.consumer.pollOnce();

    assert.equal(
      result.workerStatus,
      "already_processed"
    );

    assert.equal(f.calls.process.length, 0);
    assert.equal(f.calls.delete, 1);
  }
);

test(
  "C238: document processor failure preserves SQS message",
  async () => {
    const f = fixture({
      processFn: async () => {
        throw new Error("MOCK_PROCESSOR_FAILURE");
      }
    });

    await assert.rejects(
      f.consumer.pollOnce(),
      /MOCK_PROCESSOR_FAILURE/
    );

    assert.equal(f.calls.delete, 0);
  }
);

test(
  "C239: active processing document is not acknowledged",
  async () => {
    const f = fixture({
      documentStatus: "processing"
    });

    await assert.rejects(
      f.consumer.pollOnce(),
      /WORKER_DOCUMENT_PROCESSING_IN_PROGRESS/
    );

    assert.equal(f.calls.delete, 0);
  }
);

test(
  "C240: exactly one visibility heartbeat during processing",
  async () => {
    const pending = deferred();

    const f = fixture({
      processFn: () => pending.promise
    });

    const running = f.consumer.pollOnce();

    await flush();

    assert.equal(
      typeof f.timers.heartbeat,
      "function"
    );

    f.timers.heartbeat();

    await flush();

    assert.equal(f.calls.visibility, 1);

    pending.resolve({
      status: "processed"
    });

    await running;

    assert.equal(f.calls.delete, 1);
    assert.equal(f.timers.heartbeat, null);
  }
);

test(
  "C241: visibility failure prevents deletion",
  async () => {
    const pending = deferred();

    const f = fixture({
      processFn: () => pending.promise,
      visibilityError: new Error(
        "MOCK_VISIBILITY_FAILURE"
      )
    });

    const running = f.consumer.pollOnce();

    await flush();

    f.timers.heartbeat();

    await flush();

    pending.resolve({
      status: "processed"
    });

    await assert.rejects(
  running,
  error => {
    assert.match(
      error.message,
      /SQS_VISIBILITY_RENEWAL_FAILED|DOCUMENT_PROCESSING_ABORTED/
    );

    // Cancellation must retain the original
    // visibility-extension failure.
    if (error.message === "DOCUMENT_PROCESSING_ABORTED") {
      assert.equal(
        error.cause?.message,
        "MOCK_VISIBILITY_FAILURE"
      );
    }

    return true;
  }
);

    assert.equal(f.calls.delete, 0);
  }
);

test(
  "C242: deadline aborts worker and prevents deletion",
  async () => {
    const pending = deferred();

    let observedSignal;

    const f = fixture({
      processFn: args => {
        observedSignal = args.signal;

        return pending.promise;
      }
    });

    const running = f.consumer.pollOnce();

    await flush();

    assert.equal(
      typeof f.timers.deadline,
      "function"
    );

    f.timers.deadline();

    assert.equal(observedSignal.aborted, true);

    pending.resolve({
      status: "processed"
    });

    await assert.rejects(
      running,
      /DOCUMENT_PROCESSING_ABORTED|DOCUMENT_PROCESSING_DEADLINE_EXCEEDED/
    );

    assert.equal(f.calls.delete, 0);
  }
);

test(
  "C243: delete failure propagates without reporting acknowledgment",
  async () => {
    const f = fixture({
      deleteError: new Error(
        "MOCK_DELETE_ERROR"
      )
    });

    await assert.rejects(
      f.consumer.pollOnce(),
      /MOCK_DELETE_ERROR/
    );

    assert.equal(f.calls.delete, 1);
  }
);

test(
  "C244: invalid checksum blocks processor and deletion",
  async () => {
    const f = fixture();

    const invalidMessage = {
      ...message,

      Body: JSON.stringify({
        ...JSON.parse(message.Body),
        documentChecksum: "b".repeat(64)
      })
    };

    await assert.rejects(
      f.consumer.handleReceivedMessage(
        invalidMessage
      ),
      /WORKER_DOCUMENT_CHECKSUM_MISMATCH/
    );

    assert.equal(f.calls.process.length, 0);
    assert.equal(f.calls.delete, 0);
  }
);


