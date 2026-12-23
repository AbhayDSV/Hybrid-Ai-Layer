
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentProcessingRecoveryRepository
} = require(
  "../src/repositories/document-processing-recovery.repository"
);

const NOW = new Date("2026-10-29T10:00:00.000Z");

function fixture({
  staleDocuments = [],
  exhaustedOutbox = []
} = {}) {
  const queries = [];
  const writes = [];

  function fakeCollection(name, results) {
    return {
      find(query, options) {
        queries.push({ name, query, options });

        return {
          sort() {
            return this;
          },
          limit() {
            return this;
          },
          async toArray() {
            return results;
          }
        };
      },
      async updateOne() {
        writes.push(name);
        throw new Error("UNEXPECTED_DATABASE_WRITE");
      }
    };
  }

  const db = {
    collection(name) {
      if (name === "documents") {
        return fakeCollection(name, staleDocuments);
      }

      if (name === "document_processing_outbox") {
        return fakeCollection(name, exhaustedOutbox);
      }

      throw new Error("UNEXPECTED_COLLECTION");
    }
  };

  return {
    repository:
      createDocumentProcessingRecoveryRepository(db),
    queries,
    writes
  };
}

test("C164: empty recovery scan is safe", async () => {
  const fake = fixture();

  const result = await fake.repository.scan({
    tenantId: "tenant-test",
    now: NOW
  });

  assert.equal(result.requiresReview, false);
  assert.deepEqual(result.staleDocuments, []);
  assert.deepEqual(result.exhaustedOutbox, []);
  assert.equal(fake.queries.length, 2);
  assert.equal(fake.writes.length, 0);
});

test("C165: stale documents require review", async () => {
  const fake = fixture({
    staleDocuments: [{
      tenantId: "tenant-test",
      documentId: "doc-001",
      status: "processing",
      processingStartedAt:
        new Date("2026-10-29T08:00:00.000Z")
    }]
  });

  const result = await fake.repository.scan({
    tenantId: "tenant-test",
    now: NOW,
    staleMinutes: 30
  });

  assert.equal(result.requiresReview, true);
  assert.equal(result.staleDocuments.length, 1);

  const query = fake.queries[0].query;

  assert.equal(query.tenantId, "tenant-test");
  assert.equal(query.status, "processing");

  assert.equal(
    query.processingStartedAt.$lte.toISOString(),
    "2026-10-29T09:30:00.000Z"
  );

  assert.equal(fake.writes.length, 0);
});

test("C166: exhausted outbox is tenant-scoped", async () => {
  const fake = fixture({
    exhaustedOutbox: [{
      tenantId: "tenant-test",
      outboxId: "outbox-001",
      documentId: "doc-001",
      attempts: 5,
      status: "pending"
    }]
  });

  const result = await fake.repository.scan({
    tenantId: "tenant-test",
    now: NOW,
    maxAttempts: 5
  });

  assert.equal(result.requiresReview, true);
  assert.equal(result.exhaustedOutbox.length, 1);

  const query = fake.queries[1].query;

  assert.equal(query.tenantId, "tenant-test");
  assert.equal(query.status, "pending");
  assert.equal(
    query.recoveryAuditStatus,
    "completed"
  );
  assert.equal(query.attempts.$gte, 5);

  assert.equal(fake.writes.length, 0);
});

test("C167: invalid tenant is rejected", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.repository.scan({
      tenantId: "",
      now: NOW
    }),
    /RECOVERY_TENANT_REQUIRED/
  );

  assert.equal(fake.queries.length, 0);
});

test("C168: invalid recovery options are rejected", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.repository.scan({
      tenantId: "tenant-test",
      now: NOW,
      staleMinutes: 0
    }),
    /RECOVERY_STALE_WINDOW_INVALID/
  );

  await assert.rejects(
    fake.repository.scan({
      tenantId: "tenant-test",
      now: NOW,
      maxAttempts: 0
    }),
    /RECOVERY_MAX_ATTEMPTS_INVALID/
  );

  await assert.rejects(
    fake.repository.scan({
      tenantId: "tenant-test",
      now: NOW,
      limit: 101
    }),
    /RECOVERY_LIMIT_INVALID/
  );

  assert.equal(fake.queries.length, 0);
});

test("C169: scan restricts returned fields", async () => {
  const fake = fixture();

  await fake.repository.scan({
    tenantId: "tenant-test",
    now: NOW
  });

  const documentProjection =
    fake.queries[0].options.projection;

  assert.equal(documentProjection.s3Key, undefined);
  assert.equal(documentProjection.documentId, 1);
  assert.equal(documentProjection.tenantId, 1);
  assert.equal(documentProjection._id, 0);

  const outboxProjection =
    fake.queries[1].options.projection;

  assert.equal(outboxProjection.outboxId, 1);
  assert.equal(outboxProjection.documentId, 1);
  assert.equal(outboxProjection._id, 0);
});

test("C170: future active lease is not eligible", async () => {
  const fake = fixture();

  await fake.repository.scan({
    tenantId: "tenant-test",
    now: NOW
  });

  const query = fake.queries[1].query;

  assert.deepEqual(query.$or, [
    { leaseUntil: null },
    { leaseUntil: { $lte: NOW } }
  ]);

  assert.equal(fake.writes.length, 0);
});

