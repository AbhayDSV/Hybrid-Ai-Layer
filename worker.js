"use strict";

// Document processing worker. Run it next to the API server
// (npm run worker). Uploaded documents are queued, sent to SQS and
// processed automatically; nothing needs to be run by hand.

require("dotenv").config();

const { SQSClient } = require("@aws-sdk/client-sqs");

const {
  connectMongoDB,
  closeMongoDB
} = require("./src/config/mongodb");

const { getPublisherConfig } = require("./src/config/sqs-publisher");

const {
  createDocumentOutboxPublisherRuntime
} = require("./src/runtime/document-outbox-publisher.runtime");

const {
  getConsumerConfig,
  createDocumentSqsConsumerService
} = require("./src/services/document-sqs-consumer.service");

const {
  createDocumentSqsWorkerService
} = require("./src/services/document-sqs-worker.service");

const { createBoundedSqsClient } = require("./src/services/sqs-bounded-client");

const {
  reconcileDocumentOutbox
} = require("./src/services/document-reconciliation.service");

const {
  createDocumentRecoveryActions
} = require("./src/services/document-recovery-actions.service");

const {
  createDocumentProcessingLeaseRepository
} = require("./src/repositories/document-processing-lease.repository");

const { createDocumentWorker } = require("./src/runtime/document-worker");

const MAX_RECONCILE_PAGES = 10;
const MAX_EXPIRED_PER_CYCLE = 20;

function intFromEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name}_INVALID`);
  }

  return value;
}

function createWorkFinder(db) {
  const documents = db.collection("documents");
  const outbox = db.collection("document_processing_outbox");

  return async function findWork() {
    const now = new Date();

    const [uploadedTenants, outboxTenants, expired] = await Promise.all([
      documents.distinct("tenantId", {
        status: "uploaded",
        embeddingStatus: "pending"
      }),
      outbox.distinct("tenantId", { status: "pending" }),
      documents
        .find(
          {
            status: "processing",
            processingLeaseUntil: { $type: "date", $lte: now }
          },
          { projection: { _id: 0, tenantId: 1, documentId: 1 } }
        )
        .limit(MAX_EXPIRED_PER_CYCLE)
        .toArray()
    ]);

    const tenants = [...new Set([...uploadedTenants, ...outboxTenants])]
      .filter(tenantId => typeof tenantId === "string" && tenantId.trim());

    return { tenants, expired };
  };
}

async function reconcileTenant(tenantId) {
  let afterId = null;

  for (let page = 0; page < MAX_RECONCILE_PAGES; page++) {
    const summary = await reconcileDocumentOutbox({ tenantId, limit: 25, afterId });

    if (summary.recovered > 0 || summary.failed > 0) {
      console.log("DOCUMENT_WORKER_RECONCILED", {
        tenantId,
        queued: summary.recovered,
        failed: summary.failed
      });
    }

    if (!summary.nextCursor) return;
    afterId = summary.nextCursor;
  }
}

async function main() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "true" ||
    process.env.SQS_CONSUMER_ENABLED !== "true"
  ) {
    throw new Error("DOCUMENT_WORKER_DISABLED: set SQS_PUBLISHER_ENABLED=true and SQS_CONSUMER_ENABLED=true");
  }

  const publisherConfig = getPublisherConfig();
  const consumerConfig = getConsumerConfig();
  const shutdownTimeoutMs = intFromEnv("DOCUMENT_WORKER_SHUTDOWN_TIMEOUT_MS", 60000, 1000, 600000);

  // No automatic SDK retries: an ambiguous SendMessage must not be
  // repeated behind the outbox's back.
  const sqsClient = new SQSClient({ region: publisherConfig.region, maxAttempts: 1 });

  let db;

  try {
    db = await connectMongoDB();
  } catch (error) {
    sqsClient.destroy();
    throw error;
  }

  const publisher = createDocumentOutboxPublisherRuntime({
    db,
    sqsClient,
    config: publisherConfig
  });

  const consumer = createDocumentSqsConsumerService({
    client: createBoundedSqsClient({ client: sqsClient }),
    worker: createDocumentSqsWorkerService(),
    config: consumerConfig
  });

  const recovery = createDocumentRecoveryActions({
    db,
    leaseRepository: createDocumentProcessingLeaseRepository(db),
    enabled: true
  });

  const worker = createDocumentWorker({
    findWork: createWorkFinder(db),
    reconcileTenant,
    publishOne: tenantId => publisher.publishOnePending({ tenantId }),
    // Only token-fenced leases that already expired (longer than the
    // 8-minute processing deadline) are touched. The document becomes
    // processing_failed, which the next SQS delivery retries.
    recoverExpired: ({ tenantId, documentId }) =>
      recovery.recoverExpiredDocument({
        tenantId,
        documentId,
        approved: true,
        reason: "WORKER_AUTO_RECOVERY_EXPIRED_LEASE"
      }),
    pollOnce: consumer.pollOnce,
    dispatchIntervalMs: intFromEnv("DOCUMENT_WORKER_DISPATCH_INTERVAL_MS", 5000, 1000, 300000),
    publishBatchSize: publisherConfig.batchSize
  });

  let signals = 0;

  function onSignal(signal) {
    signals++;

    if (signals > 1) {
      console.error("DOCUMENT_WORKER_FORCED_EXIT", { signal });
      process.exit(1);
    }

    console.log(`Received ${signal}. Finishing the current document (Ctrl+C again to force)...`);

    worker.stop();

    // A document cut off here keeps its SQS message; it is retried
    // once its processing lease expires.
    setTimeout(() => {
      console.error("DOCUMENT_WORKER_SHUTDOWN_TIMEOUT", { shutdownTimeoutMs });
      process.exit(1);
    }, shutdownTimeoutMs).unref();
  }

  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  console.log("Document worker running", {
    queue: publisherConfig.queueName,
    region: publisherConfig.region
  });

  try {
    await worker.start();
  } finally {
    sqsClient.destroy();
    await closeMongoDB().catch(error => {
      console.error("MONGODB_CLOSE_FAILED", { error_type: error.name });
    });
  }

  console.log("Document worker stopped");
}

if (require.main === module) {
  main().catch(error => {
    console.error("DOCUMENT_WORKER_FAILED", {
      error_type: error.name,
      error_message: error.message
    });

    process.exitCode = 1;
  });
}

