
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  reconcileProcessingCommit
} = require(
  "../src/services/processing-commit-reconciliation.service"
);

const TENANT = "tenant-test";
const DOCUMENT = "document-test";
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function input(document) {
  return {
    tenantId: TENANT,
    documentId: DOCUMENT,
    token: TOKEN,
    async getDocumentFn(tenantId, documentId) {
      assert.equal(tenantId, TENANT);
      assert.equal(documentId, DOCUMENT);
      return document;
    }
  };
}

test("C188: matching committed token confirms success", async () => {
  const result = await reconcileProcessingCommit(
    input({
      tenantId: TENANT,
      documentId: DOCUMENT,
      status: "processed",
      embeddingStatus: "completed",
      lastProcessingToken: TOKEN,
      chunkCount: 3,
      embeddingModel: "mock-embedding",
      embeddingDimensions: 768
    })
  );

  assert.equal(result.status, "confirmed");
  assert.equal(result.chunkCount, 3);
});

test("C189: another worker's commit is not ours", async () => {
  const result = await reconcileProcessingCommit(
    input({
      tenantId: TENANT,
      documentId: DOCUMENT,
      status: "processed",
      embeddingStatus: "completed",
      lastProcessingToken:
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      chunkCount: 3
    })
  );

  assert.equal(result.status, "different_owner");
});

test("C190: uncommitted processing remains uncertain", async () => {
  const result = await reconcileProcessingCommit(
    input({
      tenantId: TENANT,
      documentId: DOCUMENT,
      status: "processing",
      processingToken: TOKEN
    })
  );

  assert.equal(result.status, "unconfirmed");
});

test("C191: lost lease is detected", async () => {
  const result = await reconcileProcessingCommit(
    input({
      tenantId: TENANT,
      documentId: DOCUMENT,
      status: "processing",
      processingToken:
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    })
  );

  assert.equal(result.status, "different_owner");
});

test("C192: foreign tenant document is rejected", async () => {
  await assert.rejects(
    reconcileProcessingCommit(
      input({
        tenantId: "foreign-tenant",
        documentId: DOCUMENT,
        status: "processed"
      })
    ),
    /COMMIT_RECONCILIATION_IDENTITY_MISMATCH/
  );
});

test("C193: missing document is unconfirmed", async () => {
  const result = await reconcileProcessingCommit(
    input(null)
  );

  assert.equal(result.status, "unconfirmed");
});

