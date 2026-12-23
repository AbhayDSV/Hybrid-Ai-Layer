"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDocumentWorker } = require("../src/runtime/document-worker");

const tick = () => new Promise(resolve => setImmediate(resolve));

function quietLogger() {
  const entries = [];
  const push = level => (event, details) => entries.push({ level, event, details });
  return { entries, log: push("log"), warn: push("warn"), error: push("error") };
}

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    (function check() {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("WAIT_TIMEOUT"));
      setTimeout(check, 2);
    })();
  });
}

function setup(overrides = {}) {
  const calls = [];
  const logger = quietLogger();

  const deps = {
    findWork: async () => ({ tenants: [], expired: [] }),
    reconcileTenant: async tenantId => { calls.push(["reconcile", tenantId]); },
    publishOne: async tenantId => { calls.push(["publish", tenantId]); return { tenantId, status: "idle" }; },
    recoverExpired: async document => { calls.push(["recover", document.documentId]); return { status: "recovered_for_review" }; },
    pollOnce: async () => { await tick(); return { status: "idle" }; },
    logger,
    dispatchIntervalMs: 1,
    errorBackoffMs: 1,
    ...overrides
  };

  return { calls, logger, worker: createDocumentWorker(deps) };
}

test("DW1: reconciles a tenant, then publishes until the outbox is idle", async () => {
  const results = [{ status: "dispatched" }, { status: "dispatched" }, { status: "idle" }];
  let cycles = 0;

  const { calls, worker } = setup({
    findWork: async () => {
      cycles++;
      return cycles === 1 ? { tenants: ["tenant-a"], expired: [] } : { tenants: [], expired: [] };
    },
    publishOne: async tenantId => {
      calls.push(["publish", tenantId]);
      return results.shift() || { status: "idle" };
    }
  });

  const running = worker.start();
  await waitFor(() => cycles >= 2);
  await worker.stop();
  await running;

  assert.deepEqual(calls, [
    ["reconcile", "tenant-a"],
    ["publish", "tenant-a"],
    ["publish", "tenant-a"],
    ["publish", "tenant-a"]
  ]);
});

test("DW2: publishing stops at the batch size", async () => {
  let cycles = 0;
  let published = 0;

  const { worker } = setup({
    publishBatchSize: 3,
    findWork: async () => (++cycles === 1 ? { tenants: ["tenant-a"], expired: [] } : { tenants: [], expired: [] }),
    publishOne: async () => { published++; return { status: "dispatched" }; }
  });

  const running = worker.start();
  await waitFor(() => cycles >= 2);
  await worker.stop();
  await running;

  assert.equal(published, 3);
});

test("DW3: one tenant failing does not block other tenants", async () => {
  let cycles = 0;

  const { calls, logger, worker } = setup({
    findWork: async () => (++cycles === 1 ? { tenants: ["bad", "good"], expired: [] } : { tenants: [], expired: [] }),
    reconcileTenant: async tenantId => {
      calls.push(["reconcile", tenantId]);
      if (tenantId === "bad") throw new Error("MONGO_DOWN");
    }
  });

  const running = worker.start();
  await waitFor(() => cycles >= 2);
  await worker.stop();
  await running;

  assert.deepEqual(calls.filter(call => call[0] === "reconcile"), [["reconcile", "bad"], ["reconcile", "good"]]);
  assert.ok(calls.some(call => call[0] === "publish" && call[1] === "good"));

  const failure = logger.entries.find(entry => entry.event === "DOCUMENT_WORKER_DISPATCH_FAILED");
  assert.deepEqual(failure.details, { tenantId: "bad", error: "MONGO_DOWN" });
});

test("DW4: expired processing leases are recovered before dispatching", async () => {
  let cycles = 0;

  const { calls, logger, worker } = setup({
    findWork: async () => (++cycles === 1
      ? { tenants: ["tenant-a"], expired: [{ tenantId: "tenant-a", documentId: "doc-1" }] }
      : { tenants: [], expired: [] })
  });

  const running = worker.start();
  await waitFor(() => cycles >= 2);
  await worker.stop();
  await running;

  assert.deepEqual(calls[0], ["recover", "doc-1"]);
  assert.ok(logger.entries.some(entry => entry.event === "DOCUMENT_WORKER_LEASE_RECOVERED"));
});

test("DW5: a failed findWork cycle is logged and retried", async () => {
  let cycles = 0;

  const { logger, worker } = setup({
    findWork: async () => {
      cycles++;
      if (cycles === 1) throw new Error("MONGO_TIMEOUT");
      return { tenants: [], expired: [] };
    }
  });

  const running = worker.start();
  await waitFor(() => cycles >= 2);
  await worker.stop();
  await running;

  assert.ok(logger.entries.some(entry =>
    entry.event === "DOCUMENT_WORKER_DISPATCH_CYCLE_FAILED" && entry.details.error === "MONGO_TIMEOUT"
  ));
});

test("DW6: message failures are logged and polling continues", async () => {
  const outcomes = [
    new Error("DOCUMENT_PROCESSING_FAILED"),
    { status: "acknowledged", workerStatus: "processed", messageId: "m-2" }
  ];
  let polls = 0;

  const { logger, worker } = setup({
    pollOnce: async () => {
      polls++;
      await tick();
      const next = outcomes.shift() || { status: "idle" };
      if (next instanceof Error) throw next;
      return next;
    }
  });

  const running = worker.start();
  await waitFor(() => polls >= 3);
  await worker.stop();
  await running;

  const events = logger.entries.map(entry => entry.event);
  assert.ok(events.includes("DOCUMENT_WORKER_MESSAGE_FAILED"));
  assert.ok(events.includes("DOCUMENT_WORKER_MESSAGE_HANDLED"));
});

test("DW7: stop() interrupts the dispatch sleep and resolves", async () => {
  const { worker } = setup({ dispatchIntervalMs: 60000 });

  const running = worker.start();
  await tick();

  const started = Date.now();
  const result = await worker.stop();

  assert.deepEqual(result, { status: "stopped" });
  assert.equal(await running, result);
  assert.ok(Date.now() - started < 1000);
  assert.equal(worker.isStopping(), true);
});

test("DW8: the in-flight document finishes before the worker stops", async () => {
  let finish;
  let handled = false;
  let polls = 0;

  const { worker } = setup({
    pollOnce: async () => {
      polls++;
      await new Promise(resolve => { finish = resolve; });
      handled = true;
      return { status: "acknowledged", workerStatus: "processed" };
    }
  });

  const running = worker.start();
  await waitFor(() => polls === 1);

  const stopped = worker.stop();
  let settled = false;
  stopped.then(() => { settled = true; });

  await tick();
  assert.equal(settled, false);

  finish();
  await stopped;
  await running;

  assert.equal(handled, true);
  assert.equal(polls, 1);
});

test("DW9: invalid configuration is rejected", () => {
  assert.throws(() => createDocumentWorker({}), /DOCUMENT_WORKER_FINDWORK_REQUIRED/);
  assert.throws(() => setup({ dispatchIntervalMs: 0 }), /DISPATCH_INTERVAL_MS_INVALID/);

  const { worker } = setup();
  worker.start();
  assert.throws(() => worker.start(), /DOCUMENT_WORKER_ALREADY_STARTED/);
  return worker.stop();
});
