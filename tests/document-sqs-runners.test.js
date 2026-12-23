
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createPublisherBatchRunner,
  createConsumerPollRunner
} = require("../src/runtime/document-sqs-runners");

test("C145: disabled publisher cannot start", () => {
  assert.throws(
    () => createPublisherBatchRunner({
      publisher: {
        async publishOnePending() {
          throw new Error("MUST_NOT_RUN");
        }
      },
      tenantId: "tenant-test"
    }),
    /SQS_PUBLISHER_DISABLED/
  );
});

test("C146: disabled consumer cannot start", () => {
  assert.throws(
    () => createConsumerPollRunner({
      consumer: {
        async pollOnce() {
          throw new Error("MUST_NOT_RUN");
        }
      }
    }),
    /SQS_CONSUMER_DISABLED/
  );
});

test("C147: publisher batch is bounded and tenant-scoped", async () => {
  const tenants = [];

  const publisher = {
    async publishOnePending(args) {
      tenants.push(args.tenantId);

      return {
        tenantId: args.tenantId,
        status: "dispatched"
      };
    }
  };

  const runner = createPublisherBatchRunner({
    publisher,
    tenantId: "tenant-test",
    enabled: true,
    batchSize: 3
  });

  const result = await runner.run();

  assert.equal(result.attempted, 3);
  assert.equal(result.completed, 3);
  assert.deepEqual(tenants, [
    "tenant-test",
    "tenant-test",
    "tenant-test"
  ]);
});

test("C148: publisher stops when queue is idle", async () => {
  let calls = 0;

  const runner = createPublisherBatchRunner({
    publisher: {
      async publishOnePending({ tenantId }) {
        calls++;
        return { tenantId, status: "idle" };
      }
    },
    tenantId: "tenant-test",
    enabled: true,
    batchSize: 10
  });

  const result = await runner.run();

  assert.equal(calls, 1);
  assert.equal(result.idle, 1);
  assert.equal(result.completed, 0);
});

test("C149: consumer performs bounded polling", async () => {
  let calls = 0;

  const runner = createConsumerPollRunner({
    consumer: {
      async pollOnce() {
        calls++;
        return {
          status: calls === 2
            ? "acknowledged"
            : "idle"
        };
      }
    },
    enabled: true,
    maxPolls: 3
  });

  const result = await runner.run();

  assert.equal(calls, 3);
  assert.equal(result.attempted, 3);
  assert.equal(result.completed, 1);
  assert.equal(result.idle, 2);
});

test("C150: shutdown waits for current operation", async () => {
  let finish;
  let calls = 0;

  const pending = new Promise(resolve => {
    finish = resolve;
  });

  const runner = createConsumerPollRunner({
    consumer: {
      async pollOnce() {
        calls++;
        await pending;
        return { status: "acknowledged" };
      }
    },
    enabled: true,
    maxPolls: 10
  });

  const running = runner.run();

  assert.equal(runner.getStatus().running, true);
  assert.equal(calls, 1);

  runner.stop();

  assert.equal(
    runner.getStatus().stopRequested,
    true
  );

  finish();

  const result = await running;

  assert.equal(result.stopped, true);
  assert.equal(result.attempted, 1);
  assert.equal(calls, 1);
  assert.equal(runner.getStatus().running, false);
});

test("C151: consumer failure stops further polling", async () => {
  let calls = 0;

  const runner = createConsumerPollRunner({
    consumer: {
      async pollOnce() {
        calls++;
        throw new Error("SIMULATED_WORKER_FAILURE");
      }
    },
    enabled: true,
    maxPolls: 10
  });

  await assert.rejects(
    runner.run(),
    /SIMULATED_WORKER_FAILURE/
  );

  assert.equal(calls, 1);
  assert.equal(runner.getStatus().running, false);
});

test("C152: concurrent runner execution is rejected", async () => {
  let finish;

  const pending = new Promise(resolve => {
    finish = resolve;
  });

  const runner = createConsumerPollRunner({
    consumer: {
      async pollOnce() {
        await pending;
        return { status: "idle" };
      }
    },
    enabled: true,
    maxPolls: 1
  });

  const first = runner.run();

  await assert.rejects(
    runner.run(),
    /RUNNER_ALREADY_RUNNING/
  );

  finish();

  await first;
});

test("C153: invalid limits and tenant are rejected", () => {
  const consumer = {
    async pollOnce() {
      return { status: "idle" };
    }
  };

  assert.throws(
    () => createConsumerPollRunner({
      consumer,
      enabled: true,
      maxPolls: 0
    }),
    /RUNNER_LIMIT_INVALID/
  );

  assert.throws(
    () => createPublisherBatchRunner({
      publisher: {
        async publishOnePending() {
          return { status: "idle" };
        }
      },
      tenantId: "",
      enabled: true
    }),
    /TENANT_ID_REQUIRED/
  );
});

test("C154: publisher rejects foreign tenant result", async () => {
  const runner = createPublisherBatchRunner({
    publisher: {
      async publishOnePending() {
        return {
          tenantId: "foreign-tenant",
          status: "dispatched"
        };
      }
    },
    tenantId: "tenant-test",
    enabled: true
  });

  await assert.rejects(
    runner.run(),
    /PUBLISHER_RESULT_INVALID/
  );
});

