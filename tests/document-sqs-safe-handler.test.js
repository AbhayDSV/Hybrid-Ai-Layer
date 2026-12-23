
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentSqsSafeHandler
} = require(
  "../src/services/document-sqs-safe-handler.service"
);

const message = {
  MessageId: "message-test",
  ReceiptHandle: "receipt-test",
  Body: "{}"
};

function deferred() {
  let resolve;
  const promise = new Promise(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function fixture(overrides = {}) {
  const calls = {
    process: 0,
    extend: 0,
    delete: 0
  };

  const scheduled = {
    heartbeat: null,
    deadline: null
  };

  const timers = {
    setInterval(fn) {
      scheduled.heartbeat = fn;
      return 1;
    },
    clearInterval() {
      scheduled.heartbeat = null;
    },
    setTimeout(fn) {
      scheduled.deadline = fn;
      return 2;
    },
    clearTimeout() {
      scheduled.deadline = null;
    }
  };

  const handler = createDocumentSqsSafeHandler({
    processMessageFn: async (msg, context) => {
      calls.process++;
      return overrides.process
        ? overrides.process(msg, context)
        : { status: "processed" };
    },
    extendVisibilityFn: async msg => {
      calls.extend++;
      return overrides.extend?.(msg);
    },
    deleteMessageFn: async msg => {
      calls.delete++;
      return overrides.delete?.(msg);
    },
    confirmSuccessFn: result =>
      result?.status === "processed" ||
      result?.status === "already_processed",
    heartbeatMs: 1000,
    maxDurationMs: 5000,
    timers
  });

  return { handler, calls, scheduled };
}

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

test("C231: processed message deleted once", async () => {
  const f = fixture();

  const result = await f.handler.handleMessage(message);

  assert.equal(result.status, "processed");
  assert.equal(f.calls.process, 1);
  assert.equal(f.calls.delete, 1);
  assert.equal(f.scheduled.heartbeat, null);
});

test("C232: deferred result is not deleted", async () => {
  const f = fixture({
    process: async () => ({ status: "deferred" })
  });

  await assert.rejects(
    f.handler.handleMessage(message),
    /DOCUMENT_PROCESSING_NOT_CONFIRMED/
  );

  assert.equal(f.calls.delete, 0);
});

test("C233: already processed is acknowledged", async () => {
  const f = fixture({
    process: async () => ({
      status: "already_processed"
    })
  });

  await f.handler.handleMessage(message);
  assert.equal(f.calls.delete, 1);
});

test("C234: heartbeat failure blocks deletion", async () => {
  const pending = deferred();

  const f = fixture({
    process: () => pending.promise,
    extend: async () => {
      throw new Error("VISIBILITY_FAILED");
    }
  });

  const running = f.handler.handleMessage(message);

  f.scheduled.heartbeat();
  await flush();

  pending.resolve({ status: "processed" });

  await assert.rejects(
    running,
    /SQS_VISIBILITY_RENEWAL_FAILED|DOCUMENT_PROCESSING_ABORTED/
  );

  assert.equal(f.calls.delete, 0);
});

test("C235: deadline blocks deletion", async () => {
  const pending = deferred();

  const f = fixture({
    process: () => pending.promise
  });

  const running = f.handler.handleMessage(message);

  f.scheduled.deadline();
  pending.resolve({ status: "processed" });

  await assert.rejects(
    running,
    /DOCUMENT_PROCESSING_DEADLINE_EXCEEDED/
  );

  assert.equal(f.calls.delete, 0);
});

