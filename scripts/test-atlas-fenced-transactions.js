
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { MongoClient } = require("mongodb");

const {
  createFencedDocumentCommitRepository
} = require(
  "../src/repositories/fenced-document-commit.repository"
);

const {
  reconcileProcessingCommit
} = require(
  "../src/services/processing-commit-reconciliation.service"
);

const TOKEN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const TENANT = "tenant-atlas-fencing-test";

function makeChunks(texts) {
  return texts.map((text, index) => ({
    chunkIndex: index,
    text,
    pageNumber: 1,
    embedding: [0.1, 0.2]
  }));
}

function input(documentId, token, chunks) {
  return {
    tenantId: TENANT,
    documentId,
    token,
    chunks,
    embeddingModel: "mock-fencing-test",
    dimensions: 2
  };
}

async function insertProcessingDocument(
  db,
  documentId,
  token,
  expiresAt = new Date(Date.now() + 600000)
) {
  await db.collection("documents").insertOne({
    tenantId: TENANT,
    documentId,
    status: "processing",
    embeddingStatus: "processing",
    processingToken: token,
    processingLeaseUntil: expiresAt,
    processingStartedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

async function runTests(db, client) {
  const repo = createFencedDocumentCommitRepository({
    db,
    client
  });

  const documents = db.collection("documents");
  const chunksCollection = db.collection("document_chunks");

  await documents.createIndex(
    { tenantId: 1, documentId: 1 },
    { unique: true }
  );

  await chunksCollection.createIndex(
    { tenantId: 1, documentId: 1, chunkIndex: 1 },
    { unique: true }
  );

  // Test-only constraint to force a duplicate-key
  // failure after the first chunk write.
  await chunksCollection.createIndex(
    { tenantId: 1, documentId: 1, text: 1 },
    { unique: true }
  );

  // C194: Successful atomic commit.
  {
    const documentId = randomUUID();

    await insertProcessingDocument(
      db,
      documentId,
      TOKEN_A
    );

    const result = await repo.commitProcessed(
      input(documentId, TOKEN_A, makeChunks([
        "Successful first chunk",
        "Successful second chunk"
      ]))
    );

    const document = await documents.findOne({
      tenantId: TENANT,
      documentId
    });

    const chunkCount = await chunksCollection.countDocuments({
      tenantId: TENANT,
      documentId
    });

    assert.equal(result.status, "processed");
    assert.equal(document.status, "processed");
    assert.equal(document.lastProcessingToken, TOKEN_A);
    assert.equal(document.processingToken, undefined);
    assert.equal(chunkCount, 2);

    console.log("C194_PASSED");
  }

  // C195: Old token cannot overwrite newer owner.
  {
    const documentId = randomUUID();

    await insertProcessingDocument(
      db,
      documentId,
      TOKEN_B
    );

    await assert.rejects(
      repo.commitProcessed(
        input(documentId, TOKEN_A, makeChunks([
          "Stale worker content"
        ]))
      ),
      /PROCESSING_LEASE_NOT_OWNED/
    );

    const document = await documents.findOne({
      tenantId: TENANT,
      documentId
    });

    const chunkCount = await chunksCollection.countDocuments({
      tenantId: TENANT,
      documentId
    });

    assert.equal(document.status, "processing");
    assert.equal(document.processingToken, TOKEN_B);
    assert.equal(chunkCount, 0);

    console.log("C195_PASSED");
  }

  // C196: A second-chunk duplicate-key error must
  // roll back the first chunk and document changes.
  {
    const documentId = randomUUID();

    await insertProcessingDocument(
      db,
      documentId,
      TOKEN_A
    );

    let failed = false;

    try {
      await repo.commitProcessed(
        input(documentId, TOKEN_A, makeChunks([
          "Duplicate content",
          "Duplicate content"
        ]))
      );
    } catch (error) {
      failed = true;

      assert.ok(
        error.code === 11000 ||
        error.codeName === "DuplicateKey"
      );
    }

    assert.equal(failed, true);

    const document = await documents.findOne({
      tenantId: TENANT,
      documentId
    });

    const chunkCount = await chunksCollection.countDocuments({
      tenantId: TENANT,
      documentId
    });

    assert.equal(document.status, "processing");
    assert.equal(document.processingToken, TOKEN_A);
    assert.equal(chunkCount, 0);

    console.log("C196_PASSED");
  }

  // C197: Confirm the exact owner that committed.
  {
    const documentId = randomUUID();

    await insertProcessingDocument(
      db,
      documentId,
      TOKEN_A
    );

    await repo.commitProcessed(
      input(documentId, TOKEN_A, makeChunks([
        "Reconciled document content"
      ]))
    );

    const result = await reconcileProcessingCommit({
      tenantId: TENANT,
      documentId,
      token: TOKEN_A,
      getDocumentFn: (tenantId, id) =>
        documents.findOne({
          tenantId,
          documentId: id
        })
    });

    assert.equal(result.status, "confirmed");
    assert.equal(result.chunkCount, 1);

    console.log("C197_PASSED");
  }

  // C198: Expired ownership cannot finalize.
  {
    const documentId = randomUUID();

    await insertProcessingDocument(
      db,
      documentId,
      TOKEN_A,
      new Date(Date.now() - 60000)
    );

    await assert.rejects(
      repo.commitProcessed(
        input(documentId, TOKEN_A, makeChunks([
          "Expired lease content"
        ]))
      ),
      /PROCESSING_LEASE_NOT_OWNED/
    );

    const chunkCount = await chunksCollection.countDocuments({
      tenantId: TENANT,
      documentId
    });

    const document = await documents.findOne({
      tenantId: TENANT,
      documentId
    });

    assert.equal(chunkCount, 0);
    assert.equal(document.status, "processing");

    console.log("C198_PASSED");
  }
}

async function main() {
  if (
    process.env.ATLAS_FENCING_TEST_APPLY !== "true"
  ) {
    console.log("ATLAS_FENCING_TEST_DRY_RUN");
    console.log("No database connection opened");
    return;
  }

  if (
    process.env.SQS_PUBLISHER_ENABLED === "true" ||
    process.env.SQS_CONSUMER_ENABLED === "true"
  ) {
    throw new Error("LIVE_SQS_MUST_REMAIN_DISABLED");
  }

  const uri = process.env.MONGODB_URI;
  const sourceDatabase = process.env.MONGODB_DB;

  if (
    !uri ||
    !sourceDatabase ||
    !/^[a-zA-Z0-9_-]+$/.test(sourceDatabase)
  ) {
    throw new Error("MONGODB_TEST_CONFIGURATION_INVALID");
  }

const temporaryDatabase =
  "fence_test_" +
  randomUUID().replace(/-/g, "").slice(0, 12);

  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 3
  });

  let connected = false;
  let temporaryDatabaseCreated = false;
  let testError = null;
  let cleanupError = null;

  try {
    await client.connect();
    connected = true;

    const db = client.db(temporaryDatabase);

    console.log("ATLAS_FENCING_TEST_DATABASE", temporaryDatabase);

    // Mark cleanup as required before the first
    // possible write or collection creation.
    temporaryDatabaseCreated = true;

    await runTests(db, client);

    console.log("ATLAS_FENCING_INTEGRATION_PASSED");
  } catch (error) {
    testError = error;

    console.error(
      "ATLAS_FENCING_INTEGRATION_FAILED",
      error.message
    );
  } finally {
    if (connected && temporaryDatabaseCreated) {
      try {
       const dropped = await client
  .db(temporaryDatabase)
  .dropDatabase();

if (dropped !== true) {
  throw new Error("TEMP_DATABASE_DROP_NOT_CONFIRMED");
}

const databases = await client.db("admin")
  .admin()
  .listDatabases({ nameOnly: true });

const stillExists = databases.databases.some(
  database => database.name === temporaryDatabase
);

if (stillExists) {
  throw new Error("TEMP_DATABASE_STILL_EXISTS");
}

        console.log("TEMP_DATABASE_CLEANUP_CONFIRMED");
      } catch (error) {
        cleanupError = error;

        console.error("TEMP_DATABASE_CLEANUP_FAILED", {
          database: temporaryDatabase,
          error: error.message
        });
      }
    }

    if (connected) {
      await client.close();
    }
  }

  if (cleanupError) {
    throw new Error(
      "ATLAS_TEST_CLEANUP_REQUIRES_ATTENTION",
      { cause: cleanupError }
    );
  }

  if (testError) {
    throw testError;
  }
}

main().catch(error => {
  console.error("ATLAS_TEST_FAILED", error.message);
  process.exitCode = 1;
});

