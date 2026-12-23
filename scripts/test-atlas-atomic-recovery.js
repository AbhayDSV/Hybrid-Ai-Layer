
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { MongoClient } = require("mongodb");

const {
  createAtomicDocumentRecoveryRepository
} = require(
  "../src/repositories/atomic-document-recovery.repository"
);

const TENANT = "tenant-recovery-test";

async function main() {
  if (process.env.ATLAS_RECOVERY_TEST_APPLY !== "true") {
    console.log("ATLAS_RECOVERY_DRY_RUN");
    return;
  }

  if (
    process.env.SQS_PUBLISHER_ENABLED === "true" ||
    process.env.SQS_CONSUMER_ENABLED === "true"
  ) {
    throw new Error("LIVE_SQS_MUST_REMAIN_DISABLED");
  }

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI_REQUIRED");
  }

  const databaseName =
    "rec_test_" +
    randomUUID().replace(/-/g, "").slice(0, 12);

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 3
  });

  let connected = false;
  let cleanupRequired = false;

  try {
    await client.connect();
    connected = true;

    const db = client.db(databaseName);
    const documents = db.collection("documents");
    const audits = db.collection("document_recovery_audit");
    const outbox = db.collection("document_processing_outbox");

    cleanupRequired = true;
    console.log("TEST_DATABASE:", databaseName);

    const repository =
      createAtomicDocumentRecoveryRepository({
        db,
        client,
        enabled: true
      });

    await repository.initializeIndexes();

    await documents.createIndex(
      { tenantId: 1, documentId: 1 },
      { unique: true }
    );

    await outbox.createIndex(
      { tenantId: 1, outboxId: 1 },
      { unique: true }
    );

    const expired = new Date(Date.now() - 120000);
    const future = new Date(Date.now() + 600000);

    // C219: Expired document recovery and audit.
    await documents.insertOne({
      tenantId: TENANT,
      documentId: "doc-expired",
      status: "processing",
      processingToken: randomUUID(),
      processingLeaseUntil: expired
    });

    const recovered = await repository.recoverExpiredDocument({
      tenantId: TENANT,
      documentId: "doc-expired",
      approved: true,
      reason: "Isolated integration test"
    });

    assert.equal(recovered.status, "recovered_for_review");

    const document = await documents.findOne({
      tenantId: TENANT,
      documentId: "doc-expired"
    });

    assert.equal(document.status, "processing_failed");
    assert.equal(document.processingToken, undefined);

    assert.equal(
      await audits.countDocuments({
        tenantId: TENANT,
        eventId: recovered.eventId
      }),
      1
    );

    console.log("C219_PASSED");

    // C220: Active lease remains unchanged.
    await documents.insertOne({
      tenantId: TENANT,
      documentId: "doc-active",
      status: "processing",
      processingToken: randomUUID(),
      processingLeaseUntil: future
    });

    const active = await repository.recoverExpiredDocument({
      tenantId: TENANT,
      documentId: "doc-active",
      approved: true,
      reason: "Must not recover"
    });

    assert.equal(active.status, "not_eligible");

    const activeDocument = await documents.findOne({
      tenantId: TENANT,
      documentId: "doc-active"
    });

    assert.equal(activeDocument.status, "processing");
    assert.equal(
      await audits.countDocuments({
        tenantId: TENANT,
        documentId: "doc-active"
      }),
      0
    );

    console.log("C220_PASSED");

    // C221: Force audit insertion failure.
    // A test-only unique index causes a duplicate
    // key error for the second matching audit.
    await audits.createIndex(
      { tenantId: 1, eventType: 1, documentId: 1 },
      { unique: true, name: "test_unique_recovery" }
    );

    await documents.insertOne({
      tenantId: TENANT,
      documentId: "doc-rollback",
      status: "processing",
      processingToken: randomUUID(),
      processingLeaseUntil: expired
    });

    await audits.insertOne({
      tenantId: TENANT,
      eventId: randomUUID(),
      eventType: "DOCUMENT_PROCESSING_RECOVERED",
      documentId: "doc-rollback",
      createdAt: new Date()
    });

    await assert.rejects(
      repository.recoverExpiredDocument({
        tenantId: TENANT,
        documentId: "doc-rollback",
        approved: true,
        reason: "Force audit rollback"
      }),
      error => error.code === 11000
    );

    const rolledBack = await documents.findOne({
      tenantId: TENANT,
      documentId: "doc-rollback"
    });

    assert.equal(rolledBack.status, "processing");
    assert.ok(rolledBack.processingToken);

    console.log("C221_PASSED");

    // C222: Exhausted outbox and audit commit.
    await outbox.insertOne({
      tenantId: TENANT,
      documentId: "doc-outbox",
      outboxId: "outbox-exhausted",
      status: "pending",
      recoveryAuditStatus: "completed",
      attempts: 5,
      leaseUntil: null
    });

    const exhausted = await repository.markExhaustedOutbox({
      tenantId: TENANT,
      documentId: "doc-outbox",
      outboxId: "outbox-exhausted",
      approved: true,
      maxAttempts: 5,
      reason: "Publisher attempts exhausted"
    });

    assert.equal(exhausted.status, "failed_requires_review");

    assert.equal(
      (await outbox.findOne({
        tenantId: TENANT,
        outboxId: "outbox-exhausted"
      })).status,
      "failed"
    );

    assert.equal(
      await audits.countDocuments({
        tenantId: TENANT,
        eventId: exhausted.eventId
      }),
      1
    );

    console.log("C222_PASSED");
    console.log("ATLAS_ATOMIC_RECOVERY_PASSED");
  } finally {
    if (connected && cleanupRequired) {
      try {
        const dropped = await client
          .db(databaseName)
          .dropDatabase();

        if (dropped !== true) {
          throw new Error("DROP_DATABASE_NOT_CONFIRMED");
        }

        const databases = await client
          .db("admin")
          .admin()
          .listDatabases({ nameOnly: true });

        if (databases.databases.some(
          item => item.name === databaseName
        )) {
          throw new Error("TEMP_DATABASE_STILL_EXISTS");
        }

        console.log("TEMP_DATABASE_CLEANUP_CONFIRMED");
      } catch (error) {
        console.error("TEMP_DATABASE_CLEANUP_FAILED", {
          databaseName,
          error: error.message
        });
        throw error;
      } finally {
        await client.close();
      }
    } else if (connected) {
      await client.close();
    }
  }
}

main().catch(error => {
  console.error("ATLAS_RECOVERY_TEST_FAILED", error.message);
  process.exitCode = 1;
});

