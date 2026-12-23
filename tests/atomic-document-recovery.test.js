
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createAtomicDocumentRecoveryRepository
} = require(
  "../src/repositories/atomic-document-recovery.repository"
);

const NOW = new Date("2026-10-29T10:00:00.000Z");

function fixture({
  documentMatched = 1,
  outboxMatched = 1,
  auditError = null
} = {}) {
  const calls = {
    document: [],
    outbox: [],
    audit: [],
    sessionsClosed: 0
  };

  const session = {
    async withTransaction(fn) {
      return fn();
    },
    async endSession() {
      calls.sessionsClosed++;
    }
  };

  const db = {
    collection(name) {
      if (name === "documents") {
        return {
          async updateOne(filter, update, options) {
            calls.document.push({ filter, update, options });
            return { matchedCount: documentMatched };
          }
        };
      }

      if (name === "document_processing_outbox") {
        return {
          async updateOne(filter, update, options) {
            calls.outbox.push({ filter, update, options });
            return { matchedCount: outboxMatched };
          }
        };
      }

      if (name === "document_recovery_audit") {
        return {
          async createIndex() {
            return "unique_tenant_recovery_event";
          },
          async insertOne(event, options) {
            calls.audit.push({ event, options });
            if (auditError) throw auditError;
            return { acknowledged: true };
          }
        };
      }

      throw new Error("UNEXPECTED_COLLECTION");
    }
  };

  const repo = createAtomicDocumentRecoveryRepository({
    db,
    client: {
      startSession: () => session
    },
    enabled: true,
    clock: () => new Date(NOW)
  });

  return { repo, calls, session };
}

function request(extra = {}) {
  return {
    tenantId: "tenant-test",
    documentId: "document-test",
    approved: true,
    reason: "Operator reviewed recovery",
    ...extra
  };
}

test("C213: recovery disabled by default", () => {
  assert.throws(
    () => createAtomicDocumentRecoveryRepository(),
    /ATOMIC_RECOVERY_DISABLED/
  );
});

test("C214: approval is mandatory before writes", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.repo.recoverExpiredDocument(
      request({ approved: false })
    ),
    /RECOVERY_APPROVAL_REQUIRED/
  );

  assert.equal(fake.calls.document.length, 0);
  assert.equal(fake.calls.audit.length, 0);
});

test("C215: expired document and audit share session", async () => {
  const fake = fixture();

  const result = await fake.repo.recoverExpiredDocument(
    request()
  );

  assert.equal(result.status, "recovered_for_review");
  assert.equal(fake.calls.document.length, 1);
  assert.equal(fake.calls.audit.length, 1);

  assert.strictEqual(
    fake.calls.document[0].options.session,
    fake.session
  );

  assert.strictEqual(
    fake.calls.audit[0].options.session,
    fake.session
  );

  assert.equal(
    fake.calls.document[0].filter.status,
    "processing"
  );

  assert.deepEqual(
    fake.calls.document[0].filter.processingLeaseUntil,
    { $type: "date", $lte: NOW }
  );

  assert.equal(
    fake.calls.audit[0].event.eventType,
    "DOCUMENT_PROCESSING_RECOVERED"
  );

  assert.equal(fake.calls.sessionsClosed, 1);
});

test("C216: ineligible document has no audit", async () => {
  const fake = fixture({ documentMatched: 0 });

  const result = await fake.repo.recoverExpiredDocument(
    request()
  );

  assert.equal(result.status, "not_eligible");
  assert.equal(fake.calls.audit.length, 0);
});

test("C217: exhausted outbox and audit share session", async () => {
  const fake = fixture();

  const result = await fake.repo.markExhaustedOutbox(
    request({
      outboxId: "outbox-test",
      maxAttempts: 5
    })
  );

  assert.equal(result.status, "failed_requires_review");
  assert.equal(fake.calls.outbox.length, 1);
  assert.equal(fake.calls.audit.length, 1);

  const update = fake.calls.outbox[0];

  assert.equal(update.filter.tenantId, "tenant-test");
  assert.deepEqual(update.filter.attempts, { $gte: 5 });

  assert.deepEqual(update.filter.$or, [
    { leaseUntil: null },
    { leaseUntil: { $lte: NOW } }
  ]);

  assert.strictEqual(update.options.session, fake.session);
  assert.strictEqual(
    fake.calls.audit[0].options.session,
    fake.session
  );

  assert.equal(
    fake.calls.audit[0].event.eventType,
    "OUTBOX_ATTEMPTS_EXHAUSTED"
  );
});

test("C218: audit insertion error propagates", async () => {
  const fake = fixture({
    auditError: new Error("SIMULATED_AUDIT_FAILURE")
  });

  await assert.rejects(
    fake.repo.recoverExpiredDocument(request()),
    /SIMULATED_AUDIT_FAILURE/
  );

  assert.equal(fake.calls.document.length, 1);
  assert.equal(fake.calls.audit.length, 1);
  assert.equal(fake.calls.sessionsClosed, 1);
});

