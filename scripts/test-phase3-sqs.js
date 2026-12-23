
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  SQSClient,
  SendMessageCommand,
  ReceiveMessageCommand,
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand
} = require("@aws-sdk/client-sqs");

const REGION = "ap-south-1";
const ACCOUNT_ID = "864456252731";

const queueUrl = process.env.PHASE3_TEST_QUEUE_URL;

function validateQueue() {
  if (!queueUrl) {
    throw new Error("PHASE3_TEST_QUEUE_URL_REQUIRED");
  }

  const parsed = new URL(queueUrl);

  const expectedPrefix =
    `https://sqs.${REGION}.amazonaws.com/` +
    `${ACCOUNT_ID}/hybrid-ai-phase3-test-`;

  if (
    parsed.search ||
    parsed.hash ||
    !queueUrl.startsWith(expectedPrefix)
  ) {
    throw new Error(
      "REFUSING_NON_ISOLATED_SQS_QUEUE"
    );
  }

  const queueName = parsed.pathname.split("/")[2];

  if (
    !/^hybrid-ai-phase3-test-[a-zA-Z0-9_-]+$/.test(
      queueName || ""
    )
  ) {
    throw new Error("INVALID_TEST_QUEUE_NAME");
  }
}

async function main() {
  validateQueue();

  if (!process.argv.includes("--apply")) {
    console.log("DRY RUN: No AWS calls performed.");
    console.log("Validated test queue:", queueUrl);
    console.log("Run with --apply to execute the test.");
    return;
  }

  const client = new SQSClient({
    region: REGION,
    maxAttempts: 1
  });

  const canaryId = crypto.randomUUID();

  const message = {
    eventType: "PHASE3_SQS_CONNECTIVITY_TEST",
    canaryId,
    createdAt: new Date().toISOString()
  };

  let receiptHandle = null;
  let messageDeleted = false;

  try {
    console.log("C245: Sending test message...");

    const sent = await client.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(message)
      })
    );

    assert.ok(sent.MessageId);

    console.log("PASS C245: Message accepted");

    console.log("C246: Receiving test message...");

    let receivedMessage = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 2,
          VisibilityTimeout: 120
        })
      );

      const candidate = response.Messages?.[0];

      if (candidate) {
        receivedMessage = candidate;
        break;
      }
    }

    assert.ok(
      receivedMessage,
      "TEST_MESSAGE_NOT_RECEIVED"
    );

    const parsed = JSON.parse(receivedMessage.Body);

    assert.equal(parsed.canaryId, canaryId);
    assert.equal(
      receivedMessage.MessageId,
      sent.MessageId
    );

    receiptHandle = receivedMessage.ReceiptHandle;

    console.log("PASS C246: Correct message received");

    console.log("C247: Extending visibility...");

    await client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: 180
      })
    );

    console.log("PASS C247: Visibility extended");

    console.log("C248: Deleting test message...");

    await client.send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle
      })
    );

    messageDeleted = true;

    console.log("PASS C248: Message deleted");
    console.log("PHASE3_SQS_CANARY_SUCCESS");
  } finally {
    if (receiptHandle && !messageDeleted) {
      console.error(
        "Test message may remain in isolated queue."
      );
    }

    client.destroy();
  }
}

main().catch(error => {
  console.error("PHASE3_SQS_CANARY_FAILED", {
    name: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

