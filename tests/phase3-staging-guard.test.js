
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  validateStagingQueue
} = require("../scripts/phase3-staging-guard");

const BASE =
  "https://sqs.ap-south-1.amazonaws.com/";

const ACCOUNT = "864456252731";

const TEST_QUEUE =
  BASE + ACCOUNT + "/hybrid-ai-phase3-test-12345";

const PRODUCTION_QUEUE =
  BASE + ACCOUNT + "/hybrid-ai-document-processing";

test("C249: isolated staging queue accepted", () => {
  const result = validateStagingQueue({
    queueUrl: TEST_QUEUE
  });

  assert.equal(result.isolated, true);
  assert.equal(result.region, "ap-south-1");
  assert.equal(result.accountId, ACCOUNT);
  assert.equal(result.queueUrl, TEST_QUEUE);
});

test("C250: production queue rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl: PRODUCTION_QUEUE
    }),
    /PHASE3_ISOLATED_QUEUE_REQUIRED/
  );
});

test("C251: foreign AWS account rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl:
        BASE +
        "123456789012/" +
        "hybrid-ai-phase3-test-12345"
    }),
    /PHASE3_ISOLATED_QUEUE_REQUIRED/
  );
});

test("C252: non-Mumbai region rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl: TEST_QUEUE,
      region: "us-east-1"
    }),
    /PHASE3_REGION_NOT_ALLOWED/
  );
});

test("C253: arbitrary queue rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl:
        BASE + ACCOUNT + "/some-other-queue"
    }),
    /PHASE3_ISOLATED_QUEUE_REQUIRED/
  );
});

test("C254: malformed URL rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl: "not-a-valid-url"
    }),
    /PHASE3_TEST_QUEUE_INVALID/
  );
});

test("C255: URL with query string rejected", () => {
  assert.throws(
    () => validateStagingQueue({
      queueUrl: TEST_QUEUE + "?unsafe=true"
    }),
    /PHASE3_TEST_QUEUE_INVALID/
  );
});

test("C256: missing queue rejected", () => {
  assert.throws(
    () => validateStagingQueue({}),
    /PHASE3_TEST_QUEUE_REQUIRED/
  );
});

