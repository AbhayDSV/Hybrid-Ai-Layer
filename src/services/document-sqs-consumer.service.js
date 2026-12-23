
"use strict";

const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const {
  createDocumentWorkerSafety
} = require("./document-worker-safety.service");

const QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

const DEFAULT_MAX_PROCESSING_MS = 480000;

function getConsumerConfig(env = process.env) {
  return {
    enabled: env.SQS_CONSUMER_ENABLED === "true",
    region: env.AWS_REGION,
    queueUrl: env.SQS_DOCUMENT_PROCESSING_QUEUE_URL,
    visibilitySeconds: 120,
    heartbeatMs: 30000,
    waitTimeSeconds: 10,
    maxProcessingMs: DEFAULT_MAX_PROCESSING_MS
  };
}

function createDocumentSqsConsumerService({
  client,
  worker,
  config = getConsumerConfig(),
  timers = {
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout
  },
  clock = () => Date.now()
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

  const maxProcessingMs =
    config.maxProcessingMs ??
    DEFAULT_MAX_PROCESSING_MS;

  if (
    !Number.isSafeInteger(maxProcessingMs) ||
    maxProcessingMs <= config.heartbeatMs * 2 ||
    maxProcessingMs > 3600000
  ) {
    throw new Error("SQS_PROCESSING_DEADLINE_INVALID");
  }

  if (
    !client ||
    typeof client.send !== "function"
  ) {
    throw new Error("SQS_CLIENT_REQUIRED");
  }

  if (
    !worker ||
    typeof worker.handleMessage !== "function"
  ) {
    throw new Error("DOCUMENT_WORKER_REQUIRED");
  }

  if (
    typeof timers.setInterval !== "function" ||
    typeof timers.clearInterval !== "function"
  ) {
    throw new Error("SQS_TIMERS_INVALID");
  }

  // Supports existing injected interval timers while
  // allowing the safety boundary to use a deadline.
  const safetyTimers = {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    setTimeout:
      timers.setTimeout || global.setTimeout,
    clearTimeout:
      timers.clearTimeout || global.clearTimeout
  };

  async function extendVisibility(message) {
    await client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: config.queueUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout:
          config.visibilitySeconds
      })
    );
  }

  async function deleteMessage(message) {
    await client.send(
      new DeleteMessageCommand({
        QueueUrl: config.queueUrl,
        ReceiptHandle: message.ReceiptHandle
      })
    );
  }

  function validateWorkerResult(result) {
    if (
      !result ||
      !["processed", "already_processed"].includes(
        result.status
      )
    ) {
      throw new Error("SQS_WORKER_RESULT_INVALID");
    }

    return result;
  }

  async function handleReceivedMessage(message) {
    if (
      !message ||
      typeof message.ReceiptHandle !== "string" ||
      !message.ReceiptHandle.trim()
    ) {
      throw new Error(
        "SQS_RECEIPT_HANDLE_REQUIRED"
      );
    }

    // One safety controller per received message.
    // No second heartbeat is created here.
    const safety = createDocumentWorkerSafety({
      processFn: async (received, context) => {
        context.checkHealthy();

        // The worker must forward context.signal
        // to processDocument().
        const result = await worker.handleMessage(
          received,
          {
            signal: context.signal
          }
        );

        context.checkHealthy();

        return validateWorkerResult(result);
      },

      extendVisibilityFn: extendVisibility,

      acknowledgeFn: deleteMessage,

      heartbeatMs: config.heartbeatMs,
      maxDurationMs: maxProcessingMs,
      timers: safetyTimers,
      clock
    });

    const result = await safety.run(message);

    return {
      status: "acknowledged",
      workerStatus: result.status,
      messageId: message.MessageId || null
    };
  }

  async function pollOnce() {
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
      throw new Error(
        "SQS_UNEXPECTED_MESSAGE_COUNT"
      );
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
