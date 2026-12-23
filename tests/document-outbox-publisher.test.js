
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentOutboxPublisherService
} = require("../src/services/document-outbox-publisher.service");

const NOW = new Date("2026-10-29T10:00:00.000Z");

function createClaim(overrides = {}) {
  return {
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    documentId: "doc-001",
    documentChecksum: "a".repeat(64),
    requestId: "original-request-001",
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    status: "pending",
    recoveryAuditStatus: "completed",
    attempts: 1,
    leaseToken: "lease-token-001",
    leaseUntil: new Date(NOW.getTime() + 120000),
    ...overrides
  };
}

function testConfig() {
  // Test-only injected configuration.
  // Does not modify process.env.
  return {
    enabled: true,
    region: "ap-south-1",
    queueUrl:
      "https://sqs.ap-south-1.amazonaws.com/" +
      "123456789012/hybrid-ai-document-processing",
    batchSize: 10,
    leaseSeconds: 120,
    maxAttempts: 5
  };
}

function createFixture({
  claim = createClaim(),
  publishError = null,
  publishResult = null,
  dispatchError = null,
  releaseError = null,
  leaseOwned = true,
  verifyError = null
} = {}) {
  const calls = {
  claim: [],
  verify: [],
  publish: [],
  dispatch: [],
  release: []
};

  const leaseRepository = {
    async claimOne(args) {
      calls.claim.push(args);
      return claim;
    },
    
    async verifyLeaseOwnership(args) {
  calls.verify.push(args);

  if (verifyError) {
    throw verifyError;
  }

  return leaseOwned;
},

    async markDispatched(args) {
      calls.dispatch.push(args);

      if (dispatchError) {
        throw dispatchError;
      }

      return {
        tenantId: args.tenantId,
        outboxId: args.outboxId,
        status: "dispatched",
        sqsMessageId: args.sqsMessageId
      };
    },

    async releaseForRetry(args) {
      calls.release.push(args);

      if (releaseError) {
        throw releaseError;
      }

      return {
        tenantId: args.tenantId,
        outboxId: args.outboxId,
        status: "pending",
        nextAttemptAt: new Date(
          args.now.getTime() +
          args.retryDelaySeconds * 1000
        )
      };
    }
  };

  const sqsAdapter = {
    async publishOne(outbox) {
      calls.publish.push(outbox);

      if (publishError) {
        throw publishError;
      }

      return publishResult || {
        tenantId: outbox.tenantId,
        outboxId: outbox.outboxId,
        sqsMessageId: "mock-sqs-message-001"
      };
    }
  };

  const service = createDocumentOutboxPublisherService({
    leaseRepository,
    sqsAdapter,
    config: testConfig(),
    clock: () => new Date(NOW)
  });

  return {
    service,
    calls
  };
}

function run(service, tenantId = "tenant-a") {
  return service.publishOnePending({ tenantId });
}

// C106: Nothing to publish.
test("C106: empty outbox returns idle without sending", async () => {
  const f = createFixture({ claim: null });

  const result = await run(f.service);

  assert.deepEqual(result, {
    tenantId: "tenant-a",
    status: "idle"
  });

  assert.equal(f.calls.claim.length, 1);
  assert.equal(f.calls.publish.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

// C107: Successful publication.
test("C107: successful publication marks dispatched", async () => {
  const f = createFixture();

  const result = await run(f.service);

  assert.equal(result.status, "dispatched");
  assert.equal(result.outboxId, "outbox-001");
  assert.equal(result.sqsMessageId, "mock-sqs-message-001");

  assert.equal(f.calls.claim.length, 1);
  assert.equal(f.calls.publish.length, 1);
  assert.equal(f.calls.dispatch.length, 1);
  assert.equal(f.calls.release.length, 0);

  assert.deepEqual(f.calls.claim[0], {
    tenantId: "tenant-a",
    leaseSeconds: 120,
    maxAttempts: 5,
    now: NOW
  });

  assert.deepEqual(f.calls.dispatch[0], {
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    leaseToken: "lease-token-001",
    sqsMessageId: "mock-sqs-message-001",
    now: NOW
  });
});

// C108: SQS rejects publication.
test("C108: SQS failure releases lease for retry", async () => {
  const f = createFixture({
    publishError: new Error("SIMULATED_SQS_FAILURE")
  });

  const result = await run(f.service);

  assert.equal(result.status, "retry_scheduled");
  assert.equal(result.attempts, 1);
  assert.equal(result.failureType, "Error");

  assert.equal(
    result.nextAttemptAt.toISOString(),
    "2026-10-29T10:00:30.000Z"
  );

  assert.equal(f.calls.publish.length, 1);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 1);

  assert.deepEqual(f.calls.release[0], {
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    leaseToken: "lease-token-001",
    attemptNumber: 1,
    retryDelaySeconds: 30,
    failureCode: "SQS_PUBLISH_FAILED",
    now: NOW
  });
});

// C109: Repository isolation violation.
test("C109: foreign tenant claim cannot reach SQS", async () => {
  const f = createFixture({
    claim: createClaim({
      tenantId: "tenant-b"
    })
  });

  await assert.rejects(
    run(f.service),
    /OUTBOX_CLAIM_INVALID/
  );

  assert.equal(f.calls.publish.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

// C110: Stale lease rejected by repository.
test("C110: stale lease cannot confirm dispatch", async () => {
  const f = createFixture({
    dispatchError: new Error("OUTBOX_LEASE_NOT_OWNED")
  });

  await assert.rejects(
    run(f.service),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.calls.publish.length, 1);
  assert.equal(f.calls.dispatch.length, 1);

  // SQS may already have accepted the message.
  // Never release the lease as an ordinary send failure.
  assert.equal(f.calls.release.length, 0);
});

// C111: MongoDB confirmation failure after SQS success.
test("C111: MongoDB dispatch failure does not resend", async () => {
  const f = createFixture({
    dispatchError: new Error("SIMULATED_MONGODB_FAILURE")
  });

  await assert.rejects(
    run(f.service),
    /SIMULATED_MONGODB_FAILURE/
  );

  assert.equal(f.calls.claim.length, 1);
  assert.equal(f.calls.publish.length, 1);
  assert.equal(f.calls.dispatch.length, 1);
  assert.equal(f.calls.release.length, 0);
});

// C112: SQS result must match the claimed outbox.
test("C112: mismatched SQS result is rejected", async () => {
  const f = createFixture({
    publishResult: {
      tenantId: "tenant-b",
      outboxId: "different-outbox",
      sqsMessageId: "mock-message"
    }
  });

  await assert.rejects(
    run(f.service),
    /SQS_PUBLISH_RESULT_INVALID/
  );

  assert.equal(f.calls.publish.length, 1);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

// C113: Validate input and claim before sending.
test("C113: invalid tenant or claim is rejected", async () => {
  const f = createFixture();

  await assert.rejects(
    run(f.service, ""),
    /TENANT_ID_REQUIRED/
  );

  assert.equal(f.calls.claim.length, 0);

  const invalidClaim = createFixture({
    claim: createClaim({
      leaseToken: "",
      attempts: 0
    })
  });

  await assert.rejects(
    run(invalidClaim.service),
    /OUTBOX_CLAIM_INVALID/
  );

  assert.equal(invalidClaim.calls.publish.length, 0);
  assert.equal(invalidClaim.calls.dispatch.length, 0);
  assert.equal(invalidClaim.calls.release.length, 0);
});



test("C114: stale lease blocks SQS publication", async () => {
  const f = createFixture({ leaseOwned: false });

  await assert.rejects(
    run(f.service),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.calls.verify.length, 1);
  assert.equal(f.calls.publish.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

test("C115: expired lease blocks SQS publication", async () => {
  const f = createFixture({
    claim: createClaim({
      leaseUntil: new Date(NOW.getTime() - 1000)
    }),
    leaseOwned: false
  });

  await assert.rejects(
    run(f.service),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.calls.publish.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

test("C116: MongoDB ownership error prevents SQS send", async () => {
  const f = createFixture({
    verifyError: new Error("SIMULATED_MONGODB_ERROR")
  });

  await assert.rejects(
    run(f.service),
    /SIMULATED_MONGODB_ERROR/
  );

  assert.equal(f.calls.verify.length, 1);
  assert.equal(f.calls.publish.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.release.length, 0);
});

