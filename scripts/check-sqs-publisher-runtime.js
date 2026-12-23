
require("dotenv").config();

const assert = require("node:assert/strict");

const {
  SQSClient,
  GetQueueUrlCommand,
  GetQueueAttributesCommand
} = require("@aws-sdk/client-sqs");

const {
  getPublisherConfig
} = require("../src/config/sqs-publisher");

const REGION = "ap-south-1";
const ACCOUNT_ID = "864456252731";
const QUEUE_NAME = "hybrid-ai-document-processing";
const DLQ_NAME = "hybrid-ai-document-processing-dlq";

async function main() {
  const config = getPublisherConfig();

  // This preflight is deliberately read-only and
  // must never run with publication enabled.
  assert.equal(
    config.enabled,
    false,
    "PUBLISHER_MUST_REMAIN_DISABLED"
  );

  assert.equal(config.region, REGION);

  const client = new SQSClient({
    region: REGION,
    maxAttempts: 2
  });

  try {
    // Resolve the queue using the AWS credentials
    // selected by the standard SDK credential chain.
    const queue = await client.send(
      new GetQueueUrlCommand({
        QueueName: QUEUE_NAME,
        QueueOwnerAWSAccountId: ACCOUNT_ID
      })
    );

    const expectedUrl =
      `https://sqs.${REGION}.amazonaws.com/` +
      `${ACCOUNT_ID}/${QUEUE_NAME}`;

    assert.equal(
      queue.QueueUrl,
      expectedUrl,
      "UNEXPECTED_QUEUE_URL"
    );

    if (config.queueUrl) {
      assert.equal(
        config.queueUrl,
        expectedUrl,
        "CONFIGURED_QUEUE_URL_MISMATCH"
      );
    }

    const response = await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: expectedUrl,
        AttributeNames: [
          "QueueArn",
          "RedrivePolicy",
          "SqsManagedSseEnabled"
        ]
      })
    );

    const attributes = response.Attributes || {};

    const expectedArn =
      `arn:aws:sqs:${REGION}:${ACCOUNT_ID}:${QUEUE_NAME}`;

    const expectedDlqArn =
      `arn:aws:sqs:${REGION}:${ACCOUNT_ID}:${DLQ_NAME}`;

    assert.equal(
      attributes.QueueArn,
      expectedArn,
      "UNEXPECTED_QUEUE_ARN"
    );

    assert.equal(
      attributes.SqsManagedSseEnabled,
      "true",
      "SQS_ENCRYPTION_NOT_ENABLED"
    );

    if (!attributes.RedrivePolicy) {
throw new Error("SQS_REDRIVE_POLICY_MISSING");
    }

    let redrive;

    try {
      redrive = JSON.parse(attributes.RedrivePolicy);
    } catch {
      throw new Error("SQS_REDRIVE_POLICY_INVALID");
    }

    assert.equal(
      redrive.deadLetterTargetArn,
      expectedDlqArn,
      "UNEXPECTED_DEAD_LETTER_QUEUE"
    );

    assert.equal(
      Number(redrive.maxReceiveCount),
      5,
      "UNEXPECTED_MAX_RECEIVE_COUNT"
    );

    console.log(JSON.stringify({
      result: "SQS_RUNTIME_PREFLIGHT_PASSED",
      publisherEnabled: config.enabled,
      region: REGION,
      queueName: QUEUE_NAME,
      queueUrlVerified: true,
      accountVerifiedFromQueueArn: true,
      sqsManagedEncryption: true,
      deadLetterQueue: DLQ_NAME,
      maxReceiveCount: 5,
      configurationQueueUrlPresent: Boolean(config.queueUrl),
      messagePublished: false
    }, null, 2));

  } finally {
    client.destroy();
  }
}

main().catch(error => {
  console.error("SQS_RUNTIME_PREFLIGHT_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

