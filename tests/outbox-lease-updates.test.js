
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createOutboxLeaseRepository
} = require("../src/repositories/outbox-lease.repository");

const NOW = new Date("2026-10-29T10:00:00.000Z");
const FUTURE = new Date("2026-10-29T10:02:00.000Z");
const PAST = new Date("2026-10-29T09:59:00.000Z");

function createFixture(overrides = {}) {
  const record = {
    outboxId: "outbox-001",
    tenantId: "tenant-a",
    documentId: "doc-001",
    status: "pending",
    recoveryAuditStatus: "completed",
    attempts: 1,
    leaseToken: "valid-token",
    leaseUntil: FUTURE,
    leasedAt: NOW,
    nextAttemptAt: NOW,
    ...overrides
  };

  let updateCalls = 0;

  function matches(filter) {
    return Object.entries(filter).every(([key, expected]) => {
      const actual = record[key];

      if (
        expected &&
        typeof expected === "object" &&
        !(expected instanceof Date)
      ) {
        if ("$gt" in expected) {
          return actual instanceof Date &&
            actual.getTime() > expected.$gt.getTime();
        }

        throw new Error(`UNSUPPORTED_FILTER: ${key}`);
      }

      if (expected === null) {
        return actual === null || actual === undefined;
      }

      return actual === expected;
    });
  }

  const db = {
    collection(name) {
      assert.equal(name, "document_processing_outbox");

      return {
        async updateOne(filter, update, options) {
          updateCalls++;

          assert.deepEqual(
            options.writeConcern,
            { w: "majority" }
          );

          if (!matches(filter)) {
            return {
              acknowledged: true,
              matchedCount: 0,
              modifiedCount: 0
            };
          }

          if (update.$set) {
            Object.assign(record, update.$set);
          }

          if (update.$unset) {
            for (const key of Object.keys(update.$unset)) {
              delete record[key];
            }
          }

          return {
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1
          };
        }
      };
    }
  };

  return {
    repo: createOutboxLeaseRepository(db),
    record,
    getUpdateCalls: () => updateCalls
  };
}

function dispatch(repo, overrides = {}) {
  return repo.markDispatched({
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    leaseToken: "valid-token",
    sqsMessageId: "sqs-message-001",
    now: NOW,
    ...overrides
  });
}

function retry(repo, overrides = {}) {
  return repo.releaseForRetry({
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    leaseToken: "valid-token",
    attemptNumber: 1,
    retryDelaySeconds: 30,
    failureCode: "SQS_SEND_FAILED",
    now: NOW,
    ...overrides
  });
}

// C81: Valid owner may finish a successful publication.
test("C81: valid lease marks outbox dispatched", async () => {
  const f = createFixture();

  const result = await dispatch(f.repo);

  assert.equal(result.status, "dispatched");
  assert.equal(result.sqsMessageId, "sqs-message-001");

  assert.equal(f.record.status, "dispatched");
  assert.equal(f.record.sqsMessageId, "sqs-message-001");
  assert.equal(f.record.leaseToken, undefined);
  assert.equal(f.record.leaseUntil, undefined);
  assert.equal(f.record.leasedAt, undefined);

  assert.equal(f.record.attempts, 1);
  assert.equal(f.getUpdateCalls(), 1);
});

// C82: A previous owner cannot finish another owner's lease.
test("C82: stale lease token cannot dispatch", async () => {
  const f = createFixture({
    leaseToken: "new-publisher-token"
  });

  await assert.rejects(
    dispatch(f.repo),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.record.status, "pending");
  assert.equal(
    f.record.leaseToken,
    "new-publisher-token"
  );
});

// C83: Tenant isolation applies to completion updates.
test("C83: wrong tenant cannot dispatch", async () => {
  const f = createFixture();

  await assert.rejects(
    dispatch(f.repo, {
      tenantId: "tenant-b"
    }),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.record.status, "pending");
  assert.equal(f.record.tenantId, "tenant-a");
});

// C84: Failed publishing releases the lease for later retry.
test("C84: retry schedules next attempt and releases lease", async () => {
  const f = createFixture();

  const result = await retry(f.repo);

  assert.equal(result.status, "pending");
  assert.equal(result.attemptNumber, 1);

  assert.equal(
    result.nextAttemptAt.toISOString(),
    "2026-10-29T10:00:30.000Z"
  );

  assert.equal(
    f.record.nextAttemptAt.toISOString(),
    "2026-10-29T10:00:30.000Z"
  );

  assert.equal(
    f.record.lastFailureCode,
    "SQS_SEND_FAILED"
  );

  assert.equal(f.record.leaseToken, undefined);
  assert.equal(f.record.leaseUntil, undefined);
  assert.equal(f.record.leasedAt, undefined);

  // claimOne already incremented attempts.
  assert.equal(f.record.attempts, 1);
});

// C85: An older claim cannot release a newer attempt.
test("C85: incorrect attempt number cannot release lease", async () => {
  const f = createFixture({
    attempts: 2
  });

  await assert.rejects(
    retry(f.repo, {
      attemptNumber: 1
    }),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.record.attempts, 2);
  assert.equal(f.record.leaseToken, "valid-token");
  assert.equal(f.record.nextAttemptAt, NOW);
});

// C86: An expired publisher cannot reschedule the record.
test("C86: expired lease cannot schedule retry", async () => {
  const f = createFixture({
    leaseUntil: PAST
  });

  await assert.rejects(
    retry(f.repo),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.record.status, "pending");
  assert.equal(f.record.leaseUntil, PAST);
  assert.equal(f.record.leaseToken, "valid-token");
});

// C87: Once dispatched, the record cannot be completed
// or released again using the previous token.
test("C87: dispatched record rejects duplicate updates", async () => {
  const f = createFixture();

  await dispatch(f.repo);

  await assert.rejects(
    dispatch(f.repo, {
      sqsMessageId: "duplicate-message"
    }),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  await assert.rejects(
    retry(f.repo),
    /OUTBOX_LEASE_NOT_OWNED/
  );

  assert.equal(f.record.status, "dispatched");
  assert.equal(f.record.sqsMessageId, "sqs-message-001");
  assert.equal(f.record.attempts, 1);
});

