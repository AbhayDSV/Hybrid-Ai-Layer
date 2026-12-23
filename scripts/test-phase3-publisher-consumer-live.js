
"use strict";

require("dotenv").config();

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
  createSqsPublisherAdapter
} = require("../src/services/sqs-publisher.adapter");

const {
  createDocumentOutboxPublisherService
} = require("../src/services/document-outbox-publisher.service");

const {
  createDocumentSqsConsumerService
} = require("../src/services/document-sqs-consumer.service");

const REGION = "ap-south-1";

const PRODUCTION_QUEUE_URL =
  "https://sqs.ap-south-1.amazonaws.com/" +
  "864456252731/hybrid-ai-document-processing";

function createQueueProxy(client, stagingUrl, counters) {
  const permitted = [
    SendMessageCommand,
    ReceiveMessageCommand,
    DeleteMessageCommand,
    ChangeMessageVisibilityCommand
  ];

  return {
    async send(command, options) {
      const Type = permitted.find(
        Candidate => command instanceof Candidate
      );

      if (!Type) {
        throw new Error("STAGING_COMMAND_BLOCKED");
      }

      if (
        command.input?.QueueUrl !== PRODUCTION_QUEUE_URL
      ) {
        throw new Error("UNAPPROVED_QUEUE_DESTINATION");
      }

      // All real network requests go ONLY to staging.
      const redirected = new Type({
        ...command.input,
        QueueUrl: stagingUrl
      });

      const result = await client.send(redirected, options);

      if (Type === SendMessageCommand) {
        counters.sent++;
      }

      if (Type === ReceiveMessageCommand) {
        counters.receivedPolls++;
      }

      if (Type === DeleteMessageCommand) {
        counters.deleted++;
      }

      if (Type === ChangeMessageVisibilityCommand) {
        counters.visibilityUpdates++;
      }

      return result;
    }
  };
}

function createTestRepository(record, counters) {
  let claimed = false;

  return {
    async claimOne({ tenantId, leaseSeconds, now }) {
      assert.equal(tenantId, record.tenantId);

      if (claimed || record.status !== "pending") {
        return null;
      }

      claimed = true;
      record.attempts = 1;
      record.leaseToken = crypto.randomUUID();
      record.leaseUntil = new Date(
        now.getTime() + leaseSeconds * 1000
      );

      counters.claimed++;

      return { ...record };
    },

    async verifyLeaseOwnership({
      tenantId,
      outboxId,
      leaseToken,
      attemptNumber,
      now
    }) {
      return (
        record.tenantId === tenantId &&
        record.outboxId === outboxId &&
        record.leaseToken === leaseToken &&
        record.attempts === attemptNumber &&
        record.leaseUntil > now &&
        record.status === "pending"
      );
    },

    async markDispatched({
      tenantId,
      outboxId,
      leaseToken,
      sqsMessageId
    }) {
      assert.equal(tenantId, record.tenantId);
      assert.equal(outboxId, record.outboxId);
      assert.equal(leaseToken, record.leaseToken);
      assert.ok(sqsMessageId);

      record.status = "dispatched";
      record.sqsMessageId = sqsMessageId;
      delete record.leaseToken;
      delete record.leaseUntil;

      counters.dispatched++;

      return { ...record };
    },

    async releaseForRetry() {
      throw new Error(
        "UNEXPECTED_PUBLISH_RETRY"
      );
    }
  };
}

async function main() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error(
      "PRODUCTION_SQS_SWITCHES_MUST_BE_DISABLED"
    );
  }

  const staging = validateStagingQueue({
    queueUrl: process.env.PHASE3_TEST_QUEUE_URL
  });

  console.log("STAGING_QUEUE_VALIDATED", {
    name: staging.queueName,
    region: staging.region
  });

  if (!process.argv.includes("--apply")) {
    console.log("PHASE3_7C_DRY_RUN");
    console.log("No AWS calls performed.");
    return;
  }

  const counters = {
    claimed: 0,
    sent: 0,
    dispatched: 0,
    receivedPolls: 0,
    deleted: 0,
    visibilityUpdates: 0,
    workerCalls: 0
  };

  const tenantId = "phase3-integration-tenant";
  const outboxId = crypto.randomUUID();
  const documentId = crypto.randomUUID();

  const record = {
    tenantId,
    outboxId,
    documentId,
    documentChecksum:
      crypto.createHash("sha256")
        .update(outboxId)
        .digest("hex"),
    requestId: crypto.randomUUID(),
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    recoveryAuditStatus: "completed",
    status: "pending",
    attempts: 0
  };

  const client = new SQSClient({
    region: REGION,
    maxAttempts: 1
  });

  try {
    const sqs = createQueueProxy(
      client,
      staging.queueUrl,
      counters
    );

    const publisherConfig = {
      enabled: true,
      region: REGION,
      queueUrl: PRODUCTION_QUEUE_URL,
      batchSize: 1,
      leaseSeconds: 120,
      maxAttempts: 1
    };

    const publisher = createDocumentOutboxPublisherService({
      leaseRepository: createTestRepository(
        record,
        counters
      ),

      sqsAdapter: createSqsPublisherAdapter({
        config: publisherConfig,
        client: sqs
      }),

      config: publisherConfig
    });

    const worker = {
      async handleMessage(message, { signal } = {}) {
        counters.workerCalls++;

        assert.equal(signal?.aborted, false);

        const payload = JSON.parse(message.Body);

        assert.equal(payload.schemaVersion, 1);
        assert.equal(
          payload.eventType,
          "DOCUMENT_PROCESSING_REQUESTED"
        );
        assert.equal(payload.tenantId, tenantId);
        assert.equal(payload.outboxId, outboxId);
        assert.equal(payload.documentId, documentId);
        assert.equal(
          payload.documentChecksum,
          record.documentChecksum
        );

        // Controlled success result.
        // No document processing or MongoDB writes.
        return { status: "processed" };
      }
    };

    const consumer = createDocumentSqsConsumerService({
      client: sqs,
      worker,
      config: {
        enabled: true,
        region: REGION,
        queueUrl: PRODUCTION_QUEUE_URL,
        visibilitySeconds: 120,
        heartbeatMs: 30000,
        waitTimeSeconds: 2,
        maxProcessingMs: 480000
      }
    });

    console.log("C261: Publishing real outbox message");

    const published = await publisher.publishOnePending({
      tenantId
    });

    assert.equal(published.status, "dispatched");
    assert.equal(published.outboxId, outboxId);
    assert.equal(counters.sent, 1);
    assert.equal(counters.dispatched, 1);

    console.log("PASS C261: Message published");
    console.log("PASS C262: Outbox marked dispatched");

    console.log("C263: Consumer polling isolated queue");

    let consumed = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await consumer.pollOnce();

      if (result.status !== "idle") {
        consumed = result;
        break;
      }
    }

    assert.ok(consumed, "TEST_MESSAGE_NOT_RECEIVED");
    assert.equal(consumed.status, "acknowledged");
    assert.equal(consumed.workerStatus, "processed");

    assert.equal(counters.workerCalls, 1);
    assert.equal(counters.deleted, 1);

    console.log("PASS C263: Consumer received message");
    console.log("PASS C264: Worker invoked once");
    console.log("PASS C265: SQS acknowledgment successful");

    const second = await publisher.publishOnePending({
      tenantId
    });

    assert.equal(second.status, "idle");
    assert.equal(counters.sent, 1);

    console.log("PASS C266: Duplicate publication blocked");

    console.log("PHASE3_7C_SUCCESS", {
      sent: counters.sent,
      deleted: counters.deleted,
      workerCalls: counters.workerCalls,
      publishedStatus: record.status
    });
  } finally {
    client.destroy();
  }
}

main().catch(error => {
  console.error("PHASE3_7C_FAILED", {
    name: error.name,
    message: error.message
  });

  console.error(
    "An unsuccessful test may leave a canary " +
    "message in the isolated SQS queue."
  );

  process.exitCode = 1;
});

