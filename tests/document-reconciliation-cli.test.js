
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseArgs
} = require("../scripts/reconcile-documents");

test("C51: CLI defaults to read-only mode", () => {
  const options = parseArgs([
    "--tenant",
    "tenant-demo-001"
  ]);

  assert.equal(options.tenantId, "tenant-demo-001");
  assert.equal(options.apply, false);
  assert.equal(options.limit, 10);
  assert.equal(options.afterId, null);
});

test("C52: write mode requires explicit apply flag", () => {
  const options = parseArgs([
    "--tenant",
    "tenant-demo-001",
    "--apply",
    "--limit",
    "5"
  ]);

  assert.equal(options.apply, true);
  assert.equal(options.limit, 5);
});

test("C53: missing tenant and invalid arguments fail", () => {
  assert.throws(
    () => parseArgs(["--apply"]),
    { message: "VALID_TENANT_ID_REQUIRED" }
  );

  assert.throws(
    () => parseArgs([
      "--tenant",
      "tenant-demo-001",
      "--limit",
      "100"
    ]),
    { message: "INVALID_RECOVERY_LIMIT" }
  );

  assert.throws(
    () => parseArgs([
      "--tenant",
      "tenant-demo-001",
      "--unknown"
    ]),
    /INVALID_ARGUMENT/
  );
});

