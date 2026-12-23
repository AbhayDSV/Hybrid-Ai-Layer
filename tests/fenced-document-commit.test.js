
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createFencedDocumentCommitRepository
} = require(
  "../src/repositories/fenced-document-commit.repository"
);

const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function validInput(overrides = {}) {
  return {
    tenantId: "tenant-test",
    documentId: "document-test",
    token: TOKEN,
    chunks: [
      {
        chunkIndex: 0,
        text: "Document content",
        pageNumber: 1,
        embedding: [0.1, 0.2]
      }
    ],
    embeddingModel: "mock-embedding",
    dimensions: 2,
    ...overrides
  };
}

function fixture({
  ownershipMatches = true,
  failChunkWrite = false
} = {}) {
  const calls = {
    updates: [],
    chunkUpdates: [],
    deletes: [],
    sessionsClosed: 0,
    transactions: 0
  };

  const session = {
    async withTransaction(fn) {
      calls.transactions++;
      return fn();
    },
    async endSession() {
      calls.sessionsClosed++;
    }
  };

  const documents = {
    async updateOne(filter, update, options) {
      calls.updates.push({ filter, update, options });

      return {
        matchedCount: ownershipMatches ? 1 : 0
      };
    }
  };

  const chunks = {
    async updateOne(filter, update, options) {
      calls.chunkUpdates.push({
        filter, update, options
      });

      if (failChunkWrite) {
        throw new Error("SIMULATED_CHUNK_WRITE_FAILED");
      }

      return { matchedCount: 1 };
    },

    async deleteMany(filter, options) {
      calls.deletes.push({ filter, options });
      return { deletedCount: 0 };
    }
  };

  const db = {
    collection(name) {
      if (name === "documents") return documents;
      if (name === "document_chunks") return chunks;
      throw new Error("UNEXPECTED_COLLECTION");
    }
  };

  const client = {
    startSession() {
      return session;
    }
  };

  return {
    repo: createFencedDocumentCommitRepository({
      db, client
    }),
    calls,
    session
  };
}

test("C178: fenced commit updates chunks and status", async () => {
  const fake = fixture();

  const result = await fake.repo.commitProcessed(
    validInput()
  );

  assert.equal(result.status, "processed");
  assert.equal(result.chunkCount, 1);

  assert.equal(fake.calls.transactions, 1);
  assert.equal(fake.calls.updates.length, 2);
  assert.equal(fake.calls.chunkUpdates.length, 1);
  assert.equal(fake.calls.deletes.length, 1);
  assert.equal(fake.calls.sessionsClosed, 1);

  assert.equal(
    fake.calls.updates[0].filter.processingToken,
    TOKEN
  );

  assert.equal(
    fake.calls.updates[1].update.$set.status,
    "processed"
  );

  assert.strictEqual(
    fake.calls.chunkUpdates[0].options.session,
    fake.session
  );

  assert.strictEqual(
    fake.calls.deletes[0].options.session,
    fake.session
  );
});

test("C179: stale token blocks chunk writes", async () => {
  const fake = fixture({ ownershipMatches: false });

  await assert.rejects(
    fake.repo.commitProcessed(validInput()),
    /PROCESSING_LEASE_NOT_OWNED/
  );

  assert.equal(fake.calls.chunkUpdates.length, 0);
  assert.equal(fake.calls.deletes.length, 0);
  assert.equal(fake.calls.sessionsClosed, 1);
});

test("C180: chunk failure prevents finalization", async () => {
  const fake = fixture({ failChunkWrite: true });

  await assert.rejects(
    fake.repo.commitProcessed(validInput()),
    /SIMULATED_CHUNK_WRITE_FAILED/
  );

  assert.equal(fake.calls.updates.length, 1);
  assert.equal(fake.calls.deletes.length, 0);
  assert.equal(fake.calls.sessionsClosed, 1);
});

test("C181: invalid chunks are rejected before transaction", async () => {
  const fake = fixture();

  await assert.rejects(
    fake.repo.commitProcessed(
      validInput({
        chunks: [
          {
            chunkIndex: 4,
            text: "Invalid index",
            embedding: [0.1, 0.2]
          }
        ]
      })
    ),
    /FENCED_COMMIT_CHUNK_INVALID/
  );

  assert.equal(fake.calls.transactions, 0);
  assert.equal(fake.calls.sessionsClosed, 0);
});

