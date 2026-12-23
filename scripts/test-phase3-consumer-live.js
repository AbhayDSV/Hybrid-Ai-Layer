
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  SQSClient,
  SendMessageCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const {
  validateStagingQueue
} = require("./phase3-staging-guard");

const {
  createDocumentSqsConsumerService
} = require("../src/services/document-sqs-consumer.service");

const REGION = "ap-south-1";

const PRODUCTION_QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

function createStagingOnlyClient(realClient, testQueueUrl) {
  const allowedCommands = new Map([
    [ReceiveMessageCommand, "ReceiveMessage"],
    [DeleteMessageCommand, "DeleteMessage"],
    [
      ChangeMessageVisibilityCommand,
      "ChangeMessageVisibility"
    ]
  ]);

  return {
    async send(command, options) {
      const entry = [...allowedCommands.entries()]
        .find(([Type]) => command instanceof Type);

      if (!entry) {
        throw new Error("STAGING_SQS_COMMAND_NOT_ALLOWED");
      }

      if (
        command.input?.QueueUrl !== PRODUCTION_QUEUE_URL
      ) {
        throw new Error("STAGING_SQS_SOURCE_INVALID");
      }

      const [Type] = entry;

      const redirectedCommand = new Type({
        ...command.input,
        QueueUrl: testQueueUrl
      });

      // Never pass the production destination
      // to the actual AWS client.
      return realClient.send(redirectedCommand, options);
    }
  };
}

async function main() {
  const config = validateStagingQueue({
    queueUrl: process.env.PHASE3_TEST_QUEUE_URL
  });

  console.log("PHASE3_STAGING_QUEUE_VALIDATED", {
    queueName: config.queueName,
    region: config.region
  });

  if (!process.argv.includes("--apply")) {
    console.log("DRY_RUN_ONLY");
    console.log("No AWS messages sent or deleted.");
    return;
  }

  const client = new SQSClient({
    region: REGION,
    maxAttempts: 1
  });

  const canaryId = crypto.randomUUID();

  let receivedCount = 0;
  let workerCallCount = 0;

  try {
    const stagingClient = createStagingOnlyClient(
      client,
      config.queueUrl
    );

    const worker = {
      async handleMessage(message, { signal } = {}) {
        workerCallCount++;

        assert.equal(signal?.aborted, false);

        const body = JSON.parse(message.Body);

        assert.equal(
          body.eventType,
          "PHASE3_CONSUMER_INTEGRATION_TEST"
        );

        assert.equal(body.canaryId, canaryId);

        // Simulate a worker that has already
        // completed the same test message.
        // No MongoDB or document writes occur.
        return {
          status: "already_processed"
        };
      }
    };

    const consumer = createDocumentSqsConsumerService({
      client: stagingClient,
      worker,
      config: {
        enabled: true,
        region: REGION,

        // The real consumer validates this exact
        // production URL. The injected client
        // redirects every operation to staging.
        queueUrl: PRODUCTION_QUEUE_URL,

        visibilitySeconds: 120,
        heartbeatMs: 30000,
        waitTimeSeconds: 2,
        maxProcessingMs: 480000
      }
    });

    console.log("C257: Sending isolated canary");

    const sendResult = await client.send(
      new SendMessageCommand({
        QueueUrl: config.queueUrl,
        MessageBody: JSON.stringify({
          eventType:
            "PHASE3_CONSUMER_INTEGRATION_TEST",
          canaryId,
          createdAt: new Date().toISOString()
        })
      })
    );

    assert.ok(sendResult.MessageId);

    console.log("PASS C257: Canary sent");

    console.log("C258: Actual consumer polling SQS");

    let result;

    for (let attempt = 0; attempt < 5; attempt++) {
      result = await consumer.pollOnce();

      if (result.status !== "idle") {
        receivedCount++;
        break;
      }
    }

    assert.equal(
      result.status,
      "acknowledged",
      "CANARY_NOT_ACKNOWLEDGED"
    );

    assert.equal(
      result.workerStatus,
      "already_processed"
    );

    assert.equal(workerCallCount, 1);
    assert.equal(receivedCount, 1);

    console.log("PASS C258: Consumer received canary");
    console.log("PASS C259: Worker invoked exactly once");
    console.log("PASS C260: Message acknowledged");

    console.log("PHASE3_CONSUMER_LIVE_SUCCESS");
  } finally {
    client.destroy();
  }
}

main().catch(error => {
  console.error("PHASE3_CONSUMER_LIVE_FAILED", {
    name: error.name,
    message: error.message
  });

  console.error(
    "If the canary was sent, it may remain in " +
    "the isolated queue for inspection or retry."
  );

  process.exitCode = 1;
});

