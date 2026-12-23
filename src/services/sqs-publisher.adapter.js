
const {
  SQSClient,
  SendMessageCommand
} = require("@aws-sdk/client-sqs");

const {
  getPublisherConfig
} = require("../config/sqs-publisher");

const EXPECTED_EVENT =
  "DOCUMENT_PROCESSING_REQUESTED";

  const SQS_SEND_TIMEOUT_MS = 10000;

function requireString(value, field) {
  if (
    typeof value !== "string" ||
    !value.trim()
  ) {
    throw new Error(`${field}_REQUIRED`);
  }

  return value;
}

function validateOutbox(outbox, now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("INVALID_PUBLISHER_TIME");
  }
  
  if (
    !outbox ||
    typeof outbox !== "object" ||
    Array.isArray(outbox)
  ) {
    throw new Error("OUTBOX_REQUIRED");
  }

  const payload = {
    eventType: requireString(
      outbox.eventType,
      "EVENT_TYPE"
    ),
    outboxId: requireString(
      outbox.outboxId,
      "OUTBOX_ID"
    ),
    tenantId: requireString(
      outbox.tenantId,
      "TENANT_ID"
    ),
    documentId: requireString(
      outbox.documentId,
      "DOCUMENT_ID"
    ),
    documentChecksum: requireString(
      outbox.documentChecksum,
      "DOCUMENT_CHECKSUM"
    ),
    requestId: requireString(
      outbox.requestId,
      "REQUEST_ID"
    )
  };

  if (payload.eventType !== EXPECTED_EVENT) {
    throw new Error("UNSUPPORTED_OUTBOX_EVENT");
  }

  if (
    !/^[a-f0-9]{64}$/i.test(
      payload.documentChecksum
    )
  ) {
    throw new Error("INVALID_DOCUMENT_CHECKSUM");
  }

  if (
    outbox.status !== "pending" ||
    outbox.recoveryAuditStatus !== "completed"
  ) {
    throw new Error("OUTBOX_NOT_READY_FOR_PUBLICATION");
  }

  if (
    typeof outbox.leaseToken !== "string" ||
    !outbox.leaseToken.trim() ||
    !(outbox.leaseUntil instanceof Date) ||
    !Number.isFinite(outbox.leaseUntil.getTime()) ||
outbox.leaseUntil.getTime() <= now.getTime()

) {
    throw new Error("OUTBOX_ACTIVE_LEASE_REQUIRED");
  }

  payload.documentChecksum =
    payload.documentChecksum.toLowerCase();

  return payload;
}

function createSqsPublisherAdapter({
  config = getPublisherConfig(),
  client = null,
  clock = () => new Date()
} = {}) {
  if (typeof clock !== "function") {
    throw new Error("CLOCK_REQUIRED");
  }
  if (!config.enabled) {
    throw new Error("SQS_PUBLISHER_DISABLED");
  }

  if (
    config.region !== "ap-south-1" ||
    typeof config.queueUrl !== "string" ||
    !config.queueUrl
  ) {
    throw new Error("SQS_PUBLISHER_CONFIG_INVALID");
  }

  // Revalidate even when configuration is injected.
  const validated = getPublisherConfig({
    AWS_REGION: config.region,
    SQS_PUBLISHER_ENABLED: "true",
    SQS_DOCUMENT_PROCESSING_QUEUE_URL:
      config.queueUrl,
    SQS_PUBLISHER_BATCH_SIZE:
      String(config.batchSize || 10),
    SQS_PUBLISHER_LEASE_SECONDS:
      String(config.leaseSeconds || 120),
    SQS_PUBLISHER_MAX_ATTEMPTS:
      String(config.maxAttempts || 5)
  });

  const sqs = client || new SQSClient({
    region: validated.region,
    maxAttempts: 1
  });

  async function publishOne(outbox) {
const payload = validateOutbox(outbox, clock());

    // Message identity remains stable on retries.
    // Standard SQS queues can still deliver duplicates.
    const command = new SendMessageCommand({
      QueueUrl: validated.queueUrl,
      MessageBody: JSON.stringify({
        schemaVersion: 1,
        ...payload
      }),
      MessageAttributes: {
        eventType: {
          DataType: "String",
          StringValue: payload.eventType
        }
      }
    });

   
    // Limit the duration of the SQS send operation.
    // AWS SDK v3 supports AbortSignal for cancellation.
    const controller = new AbortController();

    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SQS_SEND_TIMEOUT_MS);

    let response;

    try {
      response = await sqs.send(command, {
        abortSignal: controller.signal
      });

      // Reject even if a custom/mock client resolves
      // after the deadline despite being aborted.
      if (timedOut) {
        throw new Error("SQS_SEND_TIMEOUT");
      }

    } catch (error) {
      if (timedOut) {
        const timeoutError = new Error("SQS_SEND_TIMEOUT");
        timeoutError.code = "SQS_SEND_TIMEOUT";
        timeoutError.cause = error;
        throw timeoutError;
      }

      // Preserve genuine AWS service and network errors.
      throw error;

    } finally {
      clearTimeout(timeout);
    }

    if (
      typeof response?.MessageId !== "string" ||
      !response.MessageId.trim()
    ) {
      throw new Error("SQS_MESSAGE_ID_MISSING");
    }


    return {
      outboxId: payload.outboxId,
      tenantId: payload.tenantId,
      sqsMessageId: response.MessageId
    };
  }

  return {
    publishOne
  };
}

module.exports = {
  createSqsPublisherAdapter,
  validateOutbox
};

