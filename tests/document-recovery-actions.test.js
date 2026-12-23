
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentRecoveryActions
} = require(
  "../src/services/document-recovery-actions.service"
);

const NOW = new Date("2026-10-29T10:00:00.000Z");
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fixture({
  claimAllowed = true,
  outboxMatched = 1,
  finalizeError = null
} = {}) {
  const calls = {
    claim: [],
    finalize: [],
    update: []
  };

  const leaseRepository = {
    async reclaimExpired(args) {
      calls.claim.push(args);

      if (!claimAllowed) return null;

      return {
        tenantId: args.tenantId,
        documentId: args.documentId,
        token: TOKEN
      };
    },

    async finalize(args) {
      calls.finalize.push(args);

      if (finalizeError) throw finalizeError;

      return {
        status: args.outcome
      };
    }
  };

  const db = {
    collection(name) {
      assert.equal(
        name,
        "document_processing_outbox"
      );

      return {
        async updateOne(filter, update, options) {
          calls.update.push({
            filter,
            update,
            options
          });

          return { matchedCount: outboxMatched };
        }
      };
    }
  };

  const service = createDocumentRecoveryActions({
    db,
    leaseRepository,
    clock: () => new Date(NOW),
    enabled: true
  });

  return { service, calls };
}

function request(overrides = {}) {
  return {
    tenantId: "tenant-test",
    documentId: "document-test",
    approved: true,
    reason: "Reviewed abandoned processing",
    ...overrides
  };
}

test("C199: recovery actions are disabled by default", () => {
  assert.throws(
    () => createDocumentRecoveryActions(),
    /RECOVERY_ACTIONS_DISABLED/
  );
});

test("C200: explicit approval is required", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.service.recoverExpiredDocument(
      request({ approved: false })
    ),
    /RECOVERY_APPROVAL_REQUIRED/
  );

  assert.equal(fake.calls.claim.length, 0);
  assert.equal(fake.calls.finalize.length, 0);
});

test("C201: expired fenced document is recovered", async () => {
  const fake = fixture();

  const result =
    await fake.service.recoverExpiredDocument(
      request()
    );

  assert.equal(result.status, "recovered_for_review");

  assert.equal(fake.calls.claim.length, 1);
  assert.equal(fake.calls.finalize.length, 1);

  assert.equal(
    fake.calls.finalize[0].token,
    TOKEN
  );

  assert.equal(
    fake.calls.finalize[0].outcome,
    "processing_failed"
  );
});

test("C202: active lease cannot be recovered", async () => {
  const fake = fixture({
    claimAllowed: false
  });

  const result =
    await fake.service.recoverExpiredDocument(
      request()
    );

  assert.equal(result.status, "not_eligible");
  assert.equal(fake.calls.finalize.length, 0);
});

test("C203: lost ownership propagates failure", async () => {
  const fake = fixture({
    finalizeError: new Error(
      "PROCESSING_LEASE_NOT_OWNED"
    )
  });

  await assert.rejects(
    fake.service.recoverExpiredDocument(
      request()
    ),
    /PROCESSING_LEASE_NOT_OWNED/
  );

  assert.equal(fake.calls.finalize.length, 1);
});

test("C204: exhausted outbox receives failure state", async () => {
  const fake = fixture();

  const result =
    await fake.service.markExhaustedOutbox({
      ...request(),
      outboxId: "outbox-test",
      maxAttempts: 5
    });

  assert.equal(
    result.status,
    "failed_requires_review"
  );

  const { filter, update, options } =
    fake.calls.update[0];

  assert.equal(filter.tenantId, "tenant-test");
  assert.equal(filter.documentId, "document-test");
  assert.equal(filter.outboxId, "outbox-test");
  assert.deepEqual(filter.attempts, {
    $gte: 5
  });

  assert.deepEqual(filter.$or, [
    { leaseUntil: null },
    { leaseUntil: { $lte: NOW } }
  ]);

  assert.equal(update.$set.status, "failed");
  assert.equal(update.$set.reviewRequired, true);
  assert.equal(options.writeConcern.w, "majority");
});

test("C205: ineligible outbox is not marked failed", async () => {
  const fake = fixture({
    outboxMatched: 0
  });

  const result =
    await fake.service.markExhaustedOutbox({
      ...request(),
      outboxId: "outbox-test"
    });

  assert.equal(result.status, "not_eligible");
});

test("C206: invalid recovery request cannot write", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.service.markExhaustedOutbox({
      ...request({ tenantId: "" }),
      outboxId: "outbox-test"
    }),
    /RECOVERY_IDENTITY_INVALID/
  );

  await assert.rejects(
    fake.service.markExhaustedOutbox({
      ...request(),
      outboxId: "",
      maxAttempts: 5
    }),
    /RECOVERY_OUTBOX_ID_INVALID/
  );

  assert.equal(fake.calls.update.length, 0);
});

