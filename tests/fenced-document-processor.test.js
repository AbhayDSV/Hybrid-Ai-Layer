
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  createDocumentProcessor
} = require("../src/services/document-processor");

const TENANT = "tenant-test";
const DOCUMENT = "document-test";
const REQUEST = "request-test";
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const bytes = Buffer.from("Sample document content");
const checksum = crypto
  .createHash("sha256")
  .update(bytes)
  .digest("hex");

function fixture({
  claimAllowed = true,
  renewalAllowed = true,
  commitError = null,
  embedError = null,
  auditError = null
} = {}) {
  const calls = {
    claim: [],
    renew: [],
    finalize: [],
    commit: [],
    audit: [],
    heartbeatCleared: false
  };

  const lease = {
    token: TOKEN,
    expiresAt: new Date(Date.now() + 600000)
  };

  const leases = {
    async claimFresh(args) {
      calls.claim.push(args);
      return claimAllowed ? lease : null;
    },

    async renew(args) {
      calls.renew.push(args);
      return renewalAllowed
        ? { expiresAt: lease.expiresAt }
        : null;
    },

    async finalize(args) {
      calls.finalize.push(args);
      return { status: args.outcome };
    }
  };

  const commits = {
    async commitProcessed(args) {
      calls.commit.push(args);

      if (commitError) {
        throw commitError;
      }

      return {
        status: "processed",
        chunkCount: args.chunks.length
      };
    }
  };

  let heartbeatCallback;

  const processor = createDocumentProcessor({
    connectFn: async () => ({ fake: true }),
    getClientFn: () => ({ fake: true }),
    leaseRepositoryFactory: () => leases,
    commitRepositoryFactory: () => commits,

    getDocumentFn: async (tenantId, documentId) => ({
      tenantId,
      documentId,
      status: "uploaded",
      s3Bucket: "mock-bucket",
      s3Key: "mock-key",
      checksumSha256: checksum,
      contentType: "text/plain"
    }),

    s3Client: {
      async send() {
        return {
          ContentLength: bytes.length,
          Body: {
            async transformToByteArray() {
              return new Uint8Array(bytes);
            }
          }
        };
      }
    },

    extractFn: async () => [
      { pageNumber: 1, text: "Sample document content" }
    ],

    splitFn: () => [
      {
        chunkIndex: 0,
        pageNumber: 1,
        text: "Sample document content"
      }
    ],

    embedFn: async () => {
      if (embedError) {
        throw embedError;
      }

      return {
        model: "mock-embedding",
        dimensions: 2,
        vectors: [[0.1, 0.2]]
      };
    },

    auditFn: async event => {
      calls.audit.push(event.event);

      if (
        auditError &&
        event.event === auditError.event
      ) {
        throw new Error("SIMULATED_AUDIT_FAILURE");
      }
    },

    timers: {
      setInterval(fn) {
        heartbeatCallback = fn;
        return 1;
      },
      clearInterval() {
        calls.heartbeatCleared = true;
      }
    }
  });

  return {
    processDocument: processor.processDocument,
    calls,
    tick: () => heartbeatCallback?.()
  };
}

function args() {
  return {
    tenantId: TENANT,
    documentId: DOCUMENT,
    requestId: REQUEST
  };
}

test("C182: fenced processor completes successfully", async () => {
  const fake = fixture();

  const result = await fake.processDocument(args());

  assert.equal(result.status, "processed");
  assert.equal(fake.calls.claim.length, 1);
  assert.ok(fake.calls.renew.length >= 1);
  assert.equal(fake.calls.commit.length, 1);
  assert.equal(fake.calls.finalize.length, 0);

  assert.equal(fake.calls.commit[0].token, TOKEN);
  assert.equal(fake.calls.commit[0].chunks.length, 1);
  assert.equal(fake.calls.heartbeatCleared, true);
});

test("C183: rejected claim prevents persistence", async () => {
  const fake = fixture({ claimAllowed: false });

  await assert.rejects(
    fake.processDocument(args()),
    /DOCUMENT_PROCESSING_ALREADY_STARTED/
  );

  assert.equal(fake.calls.commit.length, 0);
  assert.equal(fake.calls.finalize.length, 0);
});

test("C184: lost ownership prevents chunk commit", async () => {
  const fake = fixture({ renewalAllowed: false });

  await assert.rejects(
    fake.processDocument(args()),
    /PROCESSING_LEASE_NOT_OWNED/
  );

  assert.equal(fake.calls.commit.length, 0);

  // The processor attempts only a token-fenced
  // failure update, never an unconditional reset.
  assert.equal(fake.calls.finalize.length, 1);
  assert.equal(fake.calls.finalize[0].token, TOKEN);
});

test("C185: embedding failure uses fenced failure state", async () => {
  const fake = fixture({
    embedError: new Error("EMBEDDING_FAILED")
  });

  await assert.rejects(
    fake.processDocument(args()),
    /EMBEDDING_FAILED/
  );

  assert.equal(fake.calls.commit.length, 0);
  assert.equal(fake.calls.finalize.length, 1);
  assert.equal(
    fake.calls.finalize[0].outcome,
    "processing_failed"
  );
  assert.equal(fake.calls.finalize[0].token, TOKEN);
});

test("C186: commit failure cannot report success", async () => {
  const fake = fixture({
    commitError: new Error("TRANSACTION_FAILED")
  });

  await assert.rejects(
    fake.processDocument(args()),
    /TRANSACTION_FAILED/
  );

  assert.equal(fake.calls.commit.length, 1);
  assert.equal(fake.calls.finalize.length, 0);
});

test("C187: post-commit audit failure cannot reset status", async () => {
  const fake = fixture({
    auditError: {
      event: "DOCUMENT_PROCESSING_COMPLETED"
    }
  });

  await assert.rejects(
    fake.processDocument(args()),
    /SIMULATED_AUDIT_FAILURE/
  );

  assert.equal(fake.calls.commit.length, 1);
  assert.equal(fake.calls.finalize.length, 0);
});

