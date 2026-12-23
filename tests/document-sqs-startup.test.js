
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const {
  createDocumentSqsStartup
} = require("../src/runtime/document-sqs-startup");

const {
  parseArgs,
  assertExecutionAllowed,
  main
} = require("../scripts/run-document-sqs");

function createFixture() {
  const signals = new EventEmitter();
  signals.exitCode = 0;

  const events = [];
  let finish;

  const pending = new Promise(resolve => {
    finish = resolve;
  });

  const runner = {
    async run() {
      events.push("run");
      await pending;
      events.push("finished");
      return { attempted: 1 };
    },
    stop() {
      events.push("stop");
    }
  };

  const startup = createDocumentSqsStartup({
    runner,
    signals,
    shutdownTimeoutMs: 1000,
    logger: {
      warn() {},
      error() {}
    },
    async onSettled() {
      events.push("cleanup");
    }
  });

  return {
    startup,
    signals,
    events,
    finish
  };
}

test("C155: CLI defaults to dry run", () => {
  const args = parseArgs([
    "--mode=publisher",
    "--tenant-id=tenant-test"
  ]);

  assert.equal(args.apply, false);
  assert.equal(
    assertExecutionAllowed(args, {
      AWS_REGION: "ap-south-1",
      SQS_PUBLISHER_ENABLED: "false"
    }),
    false
  );
});

test("C156: publisher requires explicit enablement", () => {
  const args = parseArgs([
    "--mode=publisher",
    "--tenant-id=tenant-test",
    "--apply"
  ]);

  assert.throws(
    () => assertExecutionAllowed(args, {
      AWS_REGION: "ap-south-1",
      SQS_PUBLISHER_ENABLED: "false"
    }),
    /SQS_PUBLISHER_DISABLED/
  );
});

test("C157: consumer requires explicit enablement", () => {
  const args = parseArgs([
    "--mode=consumer",
    "--apply"
  ]);

  assert.throws(
    () => assertExecutionAllowed(args, {
      AWS_REGION: "ap-south-1",
      SQS_CONSUMER_ENABLED: "false"
    }),
    /SQS_CONSUMER_DISABLED/
  );
});

test("C158: invalid CLI arguments are rejected", () => {
  assert.throws(
    () => parseArgs(["--mode=unknown"]),
    /MODE_REQUIRED/
  );

  assert.throws(
    () => parseArgs(["--mode=publisher", "--apply"]),
    /TENANT_ID_REQUIRED/
  );

  assert.throws(
    () => parseArgs([
      "--mode=consumer",
      "--tenant-id=tenant-test"
    ]),
    /CONSUMER_TENANT_ARGUMENT_NOT_ALLOWED/
  );
});

test("C159: SIGTERM stops new work and cleans up", async () => {
  const fake = createFixture();

  const running = fake.startup.start();

  fake.signals.emit("SIGTERM");

  assert.equal(
    fake.startup.getStatus().stopping,
    true
  );

  assert.deepEqual(
    fake.events.slice(0, 2),
    ["run", "stop"]
  );

  fake.finish();
  await running;

  assert.deepEqual(fake.events, [
    "run",
    "stop",
    "finished",
    "cleanup"
  ]);

  assert.equal(
    fake.signals.listenerCount("SIGTERM"),
    0
  );
});

test("C160: SIGINT also requests graceful stop", async () => {
  const fake = createFixture();

  const running = fake.startup.start();
  fake.signals.emit("SIGINT");

  fake.finish();
  await running;

  assert.equal(
    fake.events.filter(x => x === "stop").length,
    1
  );
  assert.equal(fake.signals.exitCode, 0);
});

test("C161: concurrent startup is rejected", async () => {
  const fake = createFixture();

  const running = fake.startup.start();

  assert.throws(
    () => fake.startup.start(),
    /STARTUP_ALREADY_STARTED/
  );

  fake.finish();
  await running;
});

test("C162: cleanup waits for operation completion", async () => {
  const fake = createFixture();

  const running = fake.startup.start();

  fake.startup.requestStop();

  assert.equal(
    fake.events.includes("cleanup"),
    false
  );

  fake.finish();
  await running;

  assert.equal(
    fake.events.at(-1),
    "cleanup"
  );
});

test("C163: CLI dry run does not connect to AWS", async () => {
  const original = console.log;
  const messages = [];

  console.log = (...args) => {
    messages.push(args);
  };

  try {
    const result = await main([
      "--mode=consumer"
    ]);

    assert.equal(result.status, "dry_run");
    assert.equal(
      messages[0][0],
      "DOCUMENT_SQS_DRY_RUN"
    );
  } finally {
    console.log = original;
  }
});

