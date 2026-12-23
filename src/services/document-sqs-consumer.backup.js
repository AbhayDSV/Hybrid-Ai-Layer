
const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

function getConsumerConfig(env = process.env) {
  return {
    enabled: env.SQS_CONSUMER_ENABLED === "true",
    region: env.AWS_REGION,
    queueUrl: env.SQS_DOCUMENT_PROCESSING_QUEUE_URL,
    visibilitySeconds: 120,
    heartbeatMs: 30000,
    waitTimeSeconds: 10
  };
}

function createDocumentSqsConsumerService({
  client,
  worker,
  config = getConsumerConfig(),
  timers = {
    setInterval: global.setInterval,
    clearInterval: global.clearInterval
  }
} = {}) {
  if (!config || config.enabled !== true) {
    throw new Error("SQS_CONSUMER_DISABLED");
  }

  if (
    config.region !== "ap-south-1" ||
    config.queueUrl !== QUEUE_URL
  ) {
    throw new Error("SQS_CONSUMER_CONFIG_INVALID");
  }

  if (
    !Number.isInteger(config.visibilitySeconds) ||
    config.visibilitySeconds < 60 ||
    config.visibilitySeconds > 43200 ||
    !Number.isInteger(config.heartbeatMs) ||
    config.heartbeatMs < 1000 ||
    config.heartbeatMs >=
      config.visibilitySeconds * 500
  ) {
    throw new Error("SQS_VISIBILITY_CONFIG_INVALID");
  }

  if (
    !Number.isInteger(config.waitTimeSeconds) ||
    config.waitTimeSeconds < 0 ||
    config.waitTimeSeconds > 20
  ) {
    throw new Error("SQS_POLL_CONFIG_INVALID");
  }

  if (!client || typeof client.send !== "function") {
    throw new Error("SQS_CLIENT_REQUIRED");
  }

  if (!worker || typeof worker.handleMessage !== "function") {
    throw new Error("DOCUMENT_WORKER_REQUIRED");
  }

  async function handleReceivedMessage(message) {
    if (
      !message ||
      typeof message.ReceiptHandle !== "string" ||
      !message.ReceiptHandle.trim()
    ) {
      throw new Error("SQS_RECEIPT_HANDLE_REQUIRED");
    }

    const receiptHandle = message.ReceiptHandle;

    let heartbeatError = null;
    let heartbeatInFlight = null;
    let stopped = false;

    const heartbeat = () => {
      if (stopped || heartbeatError || heartbeatInFlight) {
        return;
      }

      // Keep the message invisible while document
      // extraction and embeddings are running.
      heartbeatInFlight = client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: config.queueUrl,
          ReceiptHandle: receiptHandle,
          VisibilityTimeout: config.visibilitySeconds
        })
      ).catch(error => {
        heartbeatError = error;
      }).finally(() => {
        heartbeatInFlight = null;
      });
    };

    const interval = timers.setInterval(
      heartbeat,
      config.heartbeatMs
    );

    let result;
    let processingError;

    try {
      result = await worker.handleMessage(message);
    } catch (error) {
      processingError = error;
    } finally {
      stopped = true;
      timers.clearInterval(interval);

      if (heartbeatInFlight) {
        await heartbeatInFlight;
      }
    }

    // Never delete after a failed visibility extension:
    // another worker might already own this message.
    if (heartbeatError) {
      throw new Error(
        "SQS_VISIBILITY_EXTENSION_FAILED",
        { cause: heartbeatError }
      );
    }

    // Leave failed messages on the queue.
    // SQS retry/DLQ policy controls redelivery.
    if (processingError) {
      throw processingError;
    }

    if (
      !result ||
      !["processed", "already_processed"].includes(
        result.status
      )
    ) {
      throw new Error("SQS_WORKER_RESULT_INVALID");
    }

    // A successful response from the worker is
    // required before acknowledging the message.
    await client.send(
      new DeleteMessageCommand({
        QueueUrl: config.queueUrl,
        ReceiptHandle: receiptHandle
      })
    );

    return {
      status: "acknowledged",
      workerStatus: result.status,
      messageId: message.MessageId || null
    };
  }

  async function pollOnce() {
    // Only one message is received at a time.
    // This avoids unbounded parallel processing.
    const response = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: config.queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: config.waitTimeSeconds,
        VisibilityTimeout: config.visibilitySeconds,
        MessageSystemAttributeNames: [
          "ApproximateReceiveCount"
        ]
      })
    );

    const messages = response?.Messages || [];

    if (messages.length === 0) {
      return { status: "idle" };
    }

    if (messages.length !== 1) {
      throw new Error("SQS_UNEXPECTED_MESSAGE_COUNT");
    }

    return handleReceivedMessage(messages[0]);
  }

  return {
    pollOnce,
    handleReceivedMessage
  };
}

module.exports = {
  getConsumerConfig,
  createDocumentSqsConsumerService
};

