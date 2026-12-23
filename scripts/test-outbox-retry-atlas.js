
require("dotenv").config();

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const {
  createOutboxLeaseRepository
} = require("../src/repositories/outbox-lease.repository");

const DATABASE_NAME = "hybrid_ai_gateway";
const TEST_TENANT = "tenant-lease-retry-test";

async function main() {
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--run"
  ) {
    throw new Error(
      "Usage: node scripts/test-outbox-retry-atlas.js --run"
    );
  }

  if (process.env.DEV_TENANT_ID !== "tenant-demo-001") {
    throw new Error("UNEXPECTED_DEVELOPMENT_ENVIRONMENT");
  }

  if (process.env.SQS_PUBLISHER_ENABLED !== "false") {
    throw new Error("SQS_PUBLISHER_MUST_BE_DISABLED");
  }

  const db = await connectMongoDB();

  if (db.databaseName !== DATABASE_NAME) {
    throw new Error("UNEXPECTED_DATABASE");
  }

  const runId = crypto.randomUUID().replace(/-/g, "");
  const collectionName = `lease_retry_test_${runId}`;

  let collectionCreated = false;

  try {
    const collection = await db.createCollection(
      collectionName
    );

    collectionCreated = true;

    const startTime = new Date();
    const outboxId = crypto.randomUUID();

    await collection.insertOne({
      tenantId: TEST_TENANT,
      outboxId,
      documentId: crypto.randomUUID(),
      documentChecksum: "a".repeat(64),
      requestId: crypto.randomUUID(),
      eventType: "DOCUMENT_PROCESSING_REQUESTED",

      status: "pending",
      recoveryAuditStatus: "completed",

      attempts: 0,
      nextAttemptAt: startTime,
      leaseToken: null,
      leaseUntil: null,

      createdAt: startTime,
      updatedAt: startTime
    });

    // Route repository operations exclusively to
    // this temporary collection.
    const isolatedDb = {
      collection(name) {
        assert.equal(
          name,
          "document_processing_outbox"
        );

        return collection;
      }
    };

    const repo = createOutboxLeaseRepository(isolatedDb);

    // -------------------------------------------------
    // C93: Claim and simulate failed SQS publication.
    // -------------------------------------------------

    const firstClaim = await repo.claimOne({
      tenantId: TEST_TENANT,
      leaseSeconds: 120,
      maxAttempts: 5,
      now: startTime
    });

    assert.ok(firstClaim);
    assert.equal(firstClaim.attempts, 1);

    const failureTime = new Date(
      startTime.getTime() + 1000
    );

    const released = await repo.releaseForRetry({
      tenantId: TEST_TENANT,
      outboxId,
      leaseToken: firstClaim.leaseToken,
      attemptNumber: 1,
      retryDelaySeconds: 30,
      failureCode: "SQS_SEND_FAILED",
      now: failureTime
    });

    assert.equal(released.status, "pending");

    const expectedRetryTime = new Date(
      failureTime.getTime() + 30000
    );

    assert.equal(
      released.nextAttemptAt.getTime(),
      expectedRetryTime.getTime()
    );

    const afterFailure = await collection.findOne({
      tenantId: TEST_TENANT,
      outboxId
    });

    assert.equal(afterFailure.status, "pending");
    assert.equal(afterFailure.attempts, 1);
    assert.equal(
      afterFailure.lastFailureCode,
      "SQS_SEND_FAILED"
    );

    assert.equal(afterFailure.leaseToken, undefined);
    assert.equal(afterFailure.leaseUntil, undefined);
    assert.equal(afterFailure.leasedAt, undefined);

    console.log(
      "PASS C93: failed publication releases lease and schedules retry"
    );

    // -------------------------------------------------
    // C94: Retry cannot happen before scheduled time.
    // -------------------------------------------------

    const earlyTime = new Date(
      expectedRetryTime.getTime() - 1000
    );

    const earlyClaim = await repo.claimOne({
      tenantId: TEST_TENANT,
      leaseSeconds: 120,
      maxAttempts: 5,
      now: earlyTime
    });

    assert.equal(earlyClaim, null);

    const afterEarlyAttempt = await collection.findOne({
      tenantId: TEST_TENANT,
      outboxId
    });

    assert.equal(afterEarlyAttempt.attempts, 1);

    console.log(
      "PASS C94: retry blocked before scheduled time"
    );

    // -------------------------------------------------
    // C95: Retry succeeds once scheduled time arrives.
    // -------------------------------------------------

    const secondClaim = await repo.claimOne({
      tenantId: TEST_TENANT,
      leaseSeconds: 120,
      maxAttempts: 5,
      now: expectedRetryTime
    });

    assert.ok(secondClaim);
    assert.equal(secondClaim.attempts, 2);

    assert.notEqual(
      secondClaim.leaseToken,
      firstClaim.leaseToken
    );

    console.log(
      "PASS C95: retry succeeds with new lease token"
    );

    // -------------------------------------------------
    // C96: Old publisher cannot release the new lease.
    // -------------------------------------------------

    const secondAttemptTime = new Date(
      expectedRetryTime.getTime() + 1000
    );

    await assert.rejects(
      repo.releaseForRetry({
        tenantId: TEST_TENANT,
        outboxId,
        leaseToken: firstClaim.leaseToken,
        attemptNumber: 2,
        retryDelaySeconds: 30,
        failureCode: "STALE_PUBLISHER_FAILED",
        now: secondAttemptTime
      }),
      /OUTBOX_LEASE_NOT_OWNED/
    );

    const afterStaleAttempt = await collection.findOne({
      tenantId: TEST_TENANT,
      outboxId
    });

    assert.equal(
      afterStaleAttempt.leaseToken,
      secondClaim.leaseToken
    );

    assert.equal(afterStaleAttempt.attempts, 2);

    console.log(
      "PASS C96: stale publisher cannot release new lease"
    );

    // -------------------------------------------------
    // C97: Current publisher completes successfully.
    // -------------------------------------------------

    const result = await repo.markDispatched({
      tenantId: TEST_TENANT,
      outboxId,
      leaseToken: secondClaim.leaseToken,
      sqsMessageId: "simulated-sqs-message-id",
      now: secondAttemptTime
    });

    assert.equal(result.status, "dispatched");

    const finalRecord = await collection.findOne({
      tenantId: TEST_TENANT,
      outboxId
    });

    assert.ok(finalRecord);
    assert.equal(finalRecord.status, "dispatched");
    assert.equal(finalRecord.attempts, 2);
    assert.equal(finalRecord.leaseToken, undefined);
    assert.equal(finalRecord.leaseUntil, undefined);

    assert.equal(
      finalRecord.sqsMessageId,
      "simulated-sqs-message-id"
    );

    assert.equal(
      await collection.countDocuments({}),
      1
    );

    console.log(
      "PASS C97: current publisher marks record dispatched"
    );

    console.log(JSON.stringify({
      result: "ATLAS_RETRY_INTEGRATION_PASSED",
      testsPassed: 5,
      database: DATABASE_NAME,
      tenantId: TEST_TENANT,
      retryAttempts: finalRecord.attempts,
      finalStatus: finalRecord.status,
      stalePublisherRejected: true,
      sqsMessageSent: false
    }, null, 2));

  } finally {
    if (collectionCreated) {
      await db.collection(collectionName).drop();

      console.log(
        "TEMP_RETRY_TEST_COLLECTION_REMOVED"
      );
    }
  }
}

main()
  .catch(error => {
    console.error("ATLAS_RETRY_TEST_FAILED", {
      errorType: error.name,
      message: error.message
    });

    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoDB();
  });

