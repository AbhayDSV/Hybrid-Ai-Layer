
const {
  getPublisherConfig
} = require("../config/sqs-publisher");

const {
  createOutboxLeaseRepository
} = require("../repositories/outbox-lease.repository");

const {
  createSqsPublisherAdapter
} = require("../services/sqs-publisher.adapter");

const {
  createDocumentOutboxPublisherService
} = require("../services/document-outbox-publisher.service");

/**
 * Assemble the document outbox publisher.
 *
 * Safety:
 * - Does not connect to MongoDB itself.
 * - Does not claim any outbox record.
 * - Does not send SQS messages.
 * - Does not start a loop or scheduler.
 * - Refuses to initialize when publisher is disabled.
 *
 * The caller must supply an already connected
 * MongoDB database and a validated SQS client.
 */
function createDocumentOutboxPublisherRuntime({
  db,
  sqsClient,
  config = getPublisherConfig(),
  clock = () => new Date()
} = {}) {
  if (!config || config.enabled !== true) {
    throw new Error("SQS_PUBLISHER_DISABLED");
  }

  if (
    !db ||
    typeof db.collection !== "function"
  ) {
    throw new Error("MONGODB_CONNECTION_REQUIRED");
  }

  if (
    !sqsClient ||
    typeof sqsClient.send !== "function"
  ) {
    throw new Error("SQS_CLIENT_REQUIRED");
  }

  // Validate the injected configuration using
  // the same strict Mumbai queue restrictions.
  const validatedConfig = getPublisherConfig({
    AWS_REGION: config.region,
    SQS_PUBLISHER_ENABLED: "true",
    SQS_DOCUMENT_PROCESSING_QUEUE_URL:
      config.queueUrl,
    SQS_PUBLISHER_BATCH_SIZE:
      String(config.batchSize ?? 10),
    SQS_PUBLISHER_LEASE_SECONDS:
      String(config.leaseSeconds ?? 120),
    SQS_PUBLISHER_MAX_ATTEMPTS:
      String(config.maxAttempts ?? 5)
  });

  const leaseRepository =
    createOutboxLeaseRepository(db);

  const sqsAdapter = createSqsPublisherAdapter({
  config,
  client: sqsClient,
  clock
});

  const publisherService =
    createDocumentOutboxPublisherService({
      leaseRepository,
      sqsAdapter,
      config: validatedConfig,
      clock
    });

  return {
    config: {
      region: validatedConfig.region,
      queueName: validatedConfig.queueName,
      batchSize: validatedConfig.batchSize,
      leaseSeconds: validatedConfig.leaseSeconds,
      maxAttempts: validatedConfig.maxAttempts
    },

    // Returned but not invoked automatically.
    publishOnePending:
      publisherService.publishOnePending
  };
}

module.exports = {
  createDocumentOutboxPublisherRuntime
};

