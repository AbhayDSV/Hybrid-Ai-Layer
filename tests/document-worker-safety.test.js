
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentWorkerSafety
} = require(
  "../src/services/document-worker-safety.service"
);

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

function fixture({
  processFn,
  extendVisibilityFn,
  acknowledgeFn
} = {}) {
  let now = 0;

  const calls = {
    acknowledge: 0,
    extend: 0
  };

  const scheduled = {
    interval: null,
    timeout: null
  };

  const timers = {
    setInterval(fn) {
      scheduled.interval = fn;
      return 1;
    },

    clearInterval() {
      scheduled.interval = null;
    },

    setTimeout(fn) {
      scheduled.timeout = fn;
      return 2;
    },

    clearTimeout() {
      scheduled.timeout = null;
    }
  };

  const safety = createDocumentWorkerSafety({
    processFn: processFn ?? (async () => "processed"),
    extendVisibilityFn: async message => {
      calls.extend++;

      if (extendVisibilityFn) {
        return extendVisibilityFn(message);
      }
    },
    acknowledgeFn: async message => {
      calls.acknowledge++;

      if (acknowledgeFn) {
        return acknowledgeFn(message);
      }
    },
    heartbeatMs: 1000,
    maxDurationMs: 5000,
    clock: () => now,
    timers
  });

  return {
    safety,
    calls,
    scheduled,
    setNow(value) {
      now = value;
    }
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("C223: invalid configuration is rejected", () => {
  assert.throws(
    () => createDocumentWorkerSafety(),
    /WORKER_SAFETY_DEPENDENCIES_INVALID/
  );
});

test("C224: successful processing acknowledges once", async () => {
  const f = fixture();

  const result = await f.safety.run({ id: 1 });

  assert.equal(result, "processed");
  assert.equal(f.calls.acknowledge, 1);
  assert.equal(f.scheduled.interval, null);
  assert.equal(f.scheduled.timeout, null);
});

test("C225: failed processing is never acknowledged", async () => {
  const f = fixture({
    processFn: async () => {
      throw new Error("PROCESSING_FAILED");
    }
  });

  await assert.rejects(
    f.safety.run({ id: 1 }),
    /PROCESSING_FAILED/
  );

  assert.equal(f.calls.acknowledge, 0);
});

test("C226: visibility extension succeeds during work", async () => {
  const processing = deferred();

  const f = fixture({
    processFn: () => processing.promise
  });

  const running = f.safety.run({ id: 1 });

  f.scheduled.interval();
  await flush();

  assert.equal(f.calls.extend, 1);

  processing.resolve("processed");

  await running;

  assert.equal(f.calls.acknowledge, 1);
});

test("C227: visibility failure prevents acknowledgment", async () => {
  const processing = deferred();
  let signal;

  const f = fixture({
    processFn: (message, context) => {
      signal = context.signal;
      return processing.promise;
    },
    extendVisibilityFn: async () => {
      throw new Error("VISIBILITY_EXTENSION_FAILED");
    }
  });

  const running = f.safety.run({ id: 1 });

  f.scheduled.interval();
  await flush();

  assert.equal(signal.aborted, true);

  processing.resolve("processed");

  await assert.rejects(
    running,
    /SQS_VISIBILITY_RENEWAL_FAILED/
  );

  assert.equal(f.calls.acknowledge, 0);
});

test("C228: processing deadline blocks acknowledgment", async () => {
  const processing = deferred();
  let signal;

  const f = fixture({
    processFn: (message, context) => {
      signal = context.signal;
      return processing.promise;
    }
  });

  const running = f.safety.run({ id: 1 });

  f.setNow(5000);
  f.scheduled.timeout();

  assert.equal(signal.aborted, true);

  processing.resolve("processed");

  await assert.rejects(
    running,
    /DOCUMENT_PROCESSING_DEADLINE_EXCEEDED/
  );

  assert.equal(f.calls.acknowledge, 0);
});

test("C229: overlapping visibility extensions are blocked", async () => {
  const processing = deferred();
  const extension = deferred();

  const f = fixture({
    processFn: () => processing.promise,
    extendVisibilityFn: () => extension.promise
  });

  const running = f.safety.run({ id: 1 });

  f.scheduled.interval();
  await flush();

  f.scheduled.interval();
  await flush();

  assert.equal(f.calls.extend, 1);

  extension.resolve();
  await flush();

  processing.resolve("processed");

  await running;

  assert.equal(f.calls.acknowledge, 1);
});

test("C230: concurrent runs are rejected", async () => {
  const processing = deferred();

  const f = fixture({
    processFn: () => processing.promise
  });

  const first = f.safety.run({ id: 1 });

  await assert.rejects(
    f.safety.run({ id: 2 }),
    /WORKER_SAFETY_ALREADY_RUNNING/
  );

  processing.resolve("processed");

  await first;

  assert.equal(f.calls.acknowledge, 1);
});

