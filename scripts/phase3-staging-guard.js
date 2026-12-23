
"use strict";

const REGION = "ap-south-1";
const ACCOUNT_ID = "864456252731";

const PRODUCTION_QUEUE =
  `https://sqs.${REGION}.amazonaws.com/` +
  `${ACCOUNT_ID}/hybrid-ai-document-processing`;

function validateStagingQueue({
  queueUrl,
  accountId = ACCOUNT_ID,
  region = REGION
} = {}) {
  if (region !== REGION) {
    throw new Error("PHASE3_REGION_NOT_ALLOWED");
  }

  if (accountId !== ACCOUNT_ID) {
    throw new Error("PHASE3_ACCOUNT_NOT_ALLOWED");
  }

  if (
    typeof queueUrl !== "string" ||
    !queueUrl.trim()
  ) {
    throw new Error("PHASE3_TEST_QUEUE_REQUIRED");
  }

  let url;

  try {
    url = new URL(queueUrl);
  } catch {
    throw new Error("PHASE3_TEST_QUEUE_INVALID");
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !==
      `sqs.${REGION}.amazonaws.com` ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("PHASE3_TEST_QUEUE_INVALID");
  }

  const path = url.pathname
    .split("/")
    .filter(Boolean);

  if (
    path.length !== 2 ||
    path[0] !== ACCOUNT_ID ||
    !/^hybrid-ai-phase3-test-[A-Za-z0-9_-]+$/.test(
      path[1]
    )
  ) {
    throw new Error(
      "PHASE3_ISOLATED_QUEUE_REQUIRED"
    );
  }

  const normalized =
    `https://${url.hostname}/` +
    `${path[0]}/${path[1]}`;

  if (normalized === PRODUCTION_QUEUE) {
    throw new Error("PHASE3_PRODUCTION_QUEUE_BLOCKED");
  }

  return Object.freeze({
    region: REGION,
    accountId: ACCOUNT_ID,
    queueUrl: normalized,
    queueName: path[1],
    isolated: true
  });
}

module.exports = {
  validateStagingQueue
};

