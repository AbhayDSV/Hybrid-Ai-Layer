
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentProcessingLeaseRepository
} = require(
  "../src/repositories/document-processing-lease.repository"
);

const NOW = new Date("2026-10-29T10:00:00.000Z");
const TENANT = "tenant-test";
const DOC = "document-test";

function fixture({ matchedCount = 1, found = true } = {}) {
  const calls = { updates: [], reads: [] };

  const db = {
    collection(name) {
      assert.equal(name, "documents");

      return {
        async updateOne(filter, update) {
          calls.updates.push({ filter, update });
          return { matchedCount };
        },
        async findOne(filter, options) {
          calls.reads.push({ filter, options });
          return found ? { _id: "mock-id" } : null;
        }
      };
    }
  };

  return {
    repo: createDocumentProcessingLeaseRepository(db),
    calls
  };
}

test("C171: fresh claim creates a unique lease", async () => {
  const { repo, calls } = fixture();

  const result = await repo.claimFresh({
    tenantId: TENANT,
    documentId: DOC,
    now: NOW
  });

  assert.equal(result.tenantId, TENANT);
  assert.equal(result.documentId, DOC);
  assert.match(result.token, /^[0-9a-f-]{36}$/i);

  assert.equal(
    result.expiresAt.toISOString(),
    "2026-10-29T10:10:00.000Z"
  );

  assert.deepEqual(
    calls.updates[0].filter.status.$in,
    ["uploaded", "processing_failed"]
  );
});

test("C172: failed claim does not grant ownership", async () => {
  const { repo } = fixture({ matchedCount: 0 });

  const result = await repo.claimFresh({
    tenantId: TENANT,
    documentId: DOC,
    now: NOW
  });

  assert.equal(result, null);
});

test("C173: recovery requires expired fenced lease", async () => {
  const { repo, calls } = fixture();

  const result = await repo.reclaimExpired({
    tenantId: TENANT,
    documentId: DOC,
    now: NOW
  });

  assert.ok(result.token);

  const filter = calls.updates[0].filter;

  assert.equal(filter.tenantId, TENANT);
  assert.equal(filter.documentId, DOC);
  assert.equal(filter.status, "processing");
  assert.deepEqual(filter.processingToken, {
    $type: "string",
    $ne: ""
  });
  assert.deepEqual(filter.processingLeaseUntil, {
    $type: "date",
    $lte: NOW
  });
});

test("C174: active lease prevents recovery", async () => {
  // Models MongoDB rejecting the conditional update.
  const { repo } = fixture({ matchedCount: 0 });

  const result = await repo.reclaimExpired({
    tenantId: TENANT,
    documentId: DOC,
    now: NOW
  });

  assert.equal(result, null);
});

test("C175: renewal requires current owner", async () => {
  const { repo, calls } = fixture();

  const result = await repo.renew({
    tenantId: TENANT,
    documentId: DOC,
    token: "a" + "-".repeat(35),
    now: NOW
  });

  assert.ok(result.expiresAt);

  const filter = calls.updates[0].filter;

  assert.equal(filter.tenantId, TENANT);
  assert.equal(filter.processingToken, "a" + "-".repeat(35));
  assert.deepEqual(filter.processingLeaseUntil, {
    $gt: NOW
  });

  const rejected = fixture({ matchedCount: 0 });

  assert.equal(
    await rejected.repo.renew({
      tenantId: TENANT,
      documentId: DOC,
      token: "b" + "-".repeat(35),
      now: NOW
    }),
    null
  );
});

test("C176: finalization rejects stale ownership", async () => {
  const { repo, calls } = fixture({ matchedCount: 0 });

  await assert.rejects(
    repo.finalize({
      tenantId: TENANT,
      documentId: DOC,
      token: "c" + "-".repeat(35),
      now: NOW,
      outcome: "processed",
      chunkCount: 2,
      embeddingModel: "mock-embedding",
      dimensions: 768
    }),
    /PROCESSING_LEASE_NOT_OWNED/
  );

  assert.equal(calls.updates.length, 1);
  assert.deepEqual(
    calls.updates[0].filter.processingLeaseUntil,
    { $gt: NOW }
  );
});

test("C177: ownership check is tenant-scoped", async () => {
  const { repo, calls } = fixture({ found: true });

  const owned = await repo.verifyOwnership({
    tenantId: TENANT,
    documentId: DOC,
    token: "d" + "-".repeat(35),
    now: NOW
  });

  assert.equal(owned, true);

  const filter = calls.reads[0].filter;

  assert.equal(filter.tenantId, TENANT);
  assert.equal(filter.documentId, DOC);
  assert.equal(filter.status, "processing");
  assert.deepEqual(
    filter.processingLeaseUntil,
    { $gt: NOW }
  );

  const missing = fixture({ found: false });

  assert.equal(
    await missing.repo.verifyOwnership({
      tenantId: TENANT,
      documentId: DOC,
      token: "e" + "-".repeat(35),
      now: NOW
    }),
    false
  );
});

