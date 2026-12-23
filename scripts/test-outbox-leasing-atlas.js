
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

const TEST_TENANT = "tenant-lease-integration-test";

async function main() {
  if (process.argv.length !== 3 ||
      process.argv[2] !== "--run") {
    throw new Error(
      "Usage: node scripts/test-outbox-leasing-atlas.js --run"
    );
  }

  if (process.env.DEV_TENANT_ID !== "tenant-demo-001") {
    throw new Error("UNEXPECTED_DEVELOPMENT_ENVIRONMENT");
  }

  if (process.env.SQS_PUBLISHER_ENABLED !== "false") {
    throw new Error("SQS_PUBLISHER_MUST_BE_DISABLED");
  }

  const db = await connectMongoDB();

if (db.databaseName !== "hybrid_ai_gateway") {
  throw new Error("UNEXPECTED_DATABASE");
}

  const runId = crypto.randomUUID().replace(/-/g, "");
  const collectionName = `lease_test_${runId}`;

  let testCollectionCreated = false;

  try {
    // Create an isolated, uniquely named collection.
    const collection = await db.createCollection(collectionName);
    testCollectionCreated = true;

    const now = new Date();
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
      nextAttemptAt: now,
      leaseUntil: null,
      leaseToken: null,

      createdAt: now,
      updatedAt: now
    });

    // Redirect repository calls ONLY to our temporary
    // collection. No real outbox records are accessed.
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

    const foreignClaim = await repo.claimOne({
      tenantId: "another-test-tenant",
      now
    });

    assert.equal(foreignClaim, null);
    console.log("PASS C89: foreign tenant cannot claim");

    // Two independent claim requests race against the
    // same actual MongoDB collection.
    const [claimA, claimB] = await Promise.all([
      repo.claimOne({
        tenantId: TEST_TENANT,
        now,
        leaseSeconds: 120,
        maxAttempts: 5
      }),
      repo.claimOne({
        tenantId: TEST_TENANT,
        now,
        leaseSeconds: 120,
        maxAttempts: 5
      })
    ]);

    const successes = [claimA, claimB].filter(Boolean);

    assert.equal(successes.length, 1);

    const firstClaim = successes[0];

    assert.equal(firstClaim.attempts, 1);
    assert.equal(firstClaim.tenantId, TEST_TENANT);

    console.log("PASS C88: only one concurrent claim");

    // Advance logical test time beyond the first lease.
    // No real sleeping or waiting is required.
    const later = new Date(now.getTime() + 180000);

    const secondClaim = await repo.claimOne({
      tenantId: TEST_TENANT,
      now: later,
      leaseSeconds: 120,
      maxAttempts: 5
    });

    assert.ok(secondClaim);
    assert.equal(secondClaim.attempts, 2);

    assert.notEqual(
      secondClaim.leaseToken,
      firstClaim.leaseToken
    );

    console.log("PASS C90: expired lease reclaimed");

    // Old publisher must not modify the new owner's
    // record, even when the outboxId is unchanged.
    await assert.rejects(
      repo.markDispatched({
        tenantId: TEST_TENANT,
        outboxId,
        leaseToken: firstClaim.leaseToken,
        sqsMessageId: "old-message",
        now: later
      }),
      /OUTBOX_LEASE_NOT_OWNED/
    );

    console.log("PASS C91: stale lease rejected");

    const dispatchTime = new Date(
      later.getTime() + 1000
    );

    const dispatched = await repo.markDispatched({
      tenantId: TEST_TENANT,
      outboxId,
      leaseToken: secondClaim.leaseToken,
      sqsMessageId: "integration-test-message",
      now: dispatchTime
    });

    assert.equal(dispatched.status, "dispatched");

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
      "integration-test-message"
    );

    assert.equal(
      await collection.countDocuments({}),
      1
    );

    console.log("PASS C92: current owner dispatched");

    console.log(JSON.stringify({
      result: "ATLAS_LEASE_INTEGRATION_PASSED",
      testsPassed: 5,
      tenantIsolation: true,
      concurrentClaims: "one_winner",
      staleLeaseRejected: true,
      expiredLeaseReclaimed: true,
      finalStatus: finalRecord.status,
      finalAttempts: finalRecord.attempts,
      sqsMessageSent: false
    }, null, 2));

  } finally {
    if (testCollectionCreated) {
      await db.collection(collectionName).drop();
      console.log("TEMP_TEST_COLLECTION_REMOVED");
    }
  }
}

main()
  .catch(error => {
    console.error("ATLAS_LEASE_TEST_FAILED", {
      errorType: error.name,
      message: error.message
    });

    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoDB();
  });

