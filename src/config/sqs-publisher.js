
const { URL } = require("node:url");

const EXPECTED_REGION = "ap-south-1";

const EXPECTED_QUEUE_NAME =
  "hybrid-ai-document-processing";

function parseInteger(value, fallback, min, max, name) {
  const raw =
    value === undefined || value === ""
      ? String(fallback)
      : String(value);

  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name}_INVALID`);
  }

  const parsed = Number(raw);

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < min ||
    parsed > max
  ) {
    throw new Error(`${name}_INVALID`);
  }

  return parsed;
}

function getPublisherConfig(env = process.env) {
  const enabled = env.SQS_PUBLISHER_ENABLED === "true";

  if (
    env.SQS_PUBLISHER_ENABLED !== undefined &&
    !["true", "false"].includes(
      env.SQS_PUBLISHER_ENABLED
    )
  ) {
    throw new Error(
      "SQS_PUBLISHER_ENABLED_INVALID"
    );
  }

  const region = env.AWS_REGION || EXPECTED_REGION;

  if (region !== EXPECTED_REGION) {
    throw new Error(
      "SQS_PUBLISHER_REGION_NOT_ALLOWED"
    );
  }

  const batchSize = parseInteger(
    env.SQS_PUBLISHER_BATCH_SIZE,
    10,
    1,
    10,
    "SQS_PUBLISHER_BATCH_SIZE"
  );

  const leaseSeconds = parseInteger(
    env.SQS_PUBLISHER_LEASE_SECONDS,
    120,
    30,
    900,
    "SQS_PUBLISHER_LEASE_SECONDS"
  );

  const maxAttempts = parseInteger(
    env.SQS_PUBLISHER_MAX_ATTEMPTS,
    5,
    1,
    20,
    "SQS_PUBLISHER_MAX_ATTEMPTS"
  );

  const queueUrl =
    (env.SQS_DOCUMENT_PROCESSING_QUEUE_URL || "")
      .trim();

  let parsedQueueUrl = null;

  if (queueUrl) {
    let url;

    try {
      url = new URL(queueUrl);
    } catch {
      throw new Error(
        "SQS_PUBLISHER_QUEUE_URL_INVALID"
      );
    }

    const expectedHost =
      `sqs.${EXPECTED_REGION}.amazonaws.com`;

    const pathParts = url.pathname
      .split("/")
      .filter(Boolean);

    if (
      url.protocol !== "https:" ||
      url.hostname !== expectedHost ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      pathParts.length !== 2 ||
      !/^\d{12}$/.test(pathParts[0]) ||
      pathParts[1] !== EXPECTED_QUEUE_NAME
    ) {
      throw new Error(
        "SQS_PUBLISHER_QUEUE_URL_INVALID"
      );
    }

    parsedQueueUrl = url.toString();
  }

  if (enabled && !parsedQueueUrl) {
    throw new Error(
      "SQS_PUBLISHER_QUEUE_URL_REQUIRED"
    );
  }

  return {
    enabled,
    region,
    queueUrl: parsedQueueUrl,
    queueName: EXPECTED_QUEUE_NAME,
    batchSize,
    leaseSeconds,
    maxAttempts
  };
}

module.exports = {
  getPublisherConfig
};

