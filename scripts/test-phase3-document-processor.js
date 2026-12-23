
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const { GetObjectCommand } = require("@aws-sdk/client-s3");

// This integration uses the local embedding model.
// Set before importing the provider or processor.
process.env.OLLAMA_URL =
  "http://127.0.0.1:11434";

process.env.EMBEDDING_MODEL =
  "nomic-embed-text:latest";

const {
  createDocumentProcessor
} = require("../src/services/document-processor");

const {
  createDocumentProcessingLeaseRepository
} = require(
  "../src/repositories/document-processing-lease.repository"
);

const {
  createFencedDocumentCommitRepository
} = require(
  "../src/repositories/fenced-document-commit.repository"
);

const {
  embedTexts
} = require("../src/providers/embedding.provider");

const TENANT = "phase3-e2e-test";
const DIMENSIONS = 768;

function assertSafeEnvironment() {
  if (
    process.env.SQS_PUBLISHER_ENABLED === "true" ||
    process.env.SQS_CONSUMER_ENABLED === "true"
  ) {
    throw new Error(
      "PRODUCTION_SQS_MUST_REMAIN_DISABLED"
    );
  }

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI_REQUIRED");
  }

  if (!process.env.MONGODB_DB) {
    throw new Error("MONGODB_DB_REQUIRED");
  }
}

async function main() {
  assertSafeEnvironment();

  const filePath =
    "test-files/phase3-sample.pdf";

  const buffer = await fs.readFile(filePath);

  assert.ok(buffer.length > 0);
  assert.ok(buffer.length <= 10 * 1024 * 1024);

  const checksum = crypto
    .createHash("sha256")
    .update(buffer)
    .digest("hex");

  const temporaryDatabase =
    "p3e2e_" +
    crypto.randomUUID()
      .replace(/-/g, "")
      .slice(0, 12);

  console.log("PHASE3_PROCESSOR_PREFLIGHT", {
    temporaryDatabase,
    bytes: buffer.length,
    embeddingModel:
      process.env.EMBEDDING_MODEL
  });

  // Never connect to MongoDB in dry-run mode.
  if (
    process.env.PHASE3_PROCESSOR_APPLY !== "true"
  ) {
    console.log(
      "PHASE3_PROCESSOR_DRY_RUN"
    );
    console.log(
      "No database connection or writes."
    );
    return;
  }

  const client = new MongoClient(
    process.env.MONGODB_URI,
    {
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 3
    }
  );

  let connected = false;
  let cleanupError = null;
  let testError = null;
  let db;

  const documentId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const s3Key =
    `phase3-isolated-test/${documentId}.pdf`;

  try {
    await client.connect();
    connected = true;

    db = client.db(temporaryDatabase);

    const documents =
      db.collection("documents");

    const chunkCollection =
      db.collection("document_chunks");

    await documents.createIndex(
      { tenantId: 1, documentId: 1 },
      { unique: true }
    );

    await chunkCollection.createIndex(
      {
        tenantId: 1,
        documentId: 1,
        chunkIndex: 1
      },
      { unique: true }
    );

    await documents.insertOne({
      tenantId: TENANT,
      documentId,
      status: "uploaded",
      embeddingStatus: "pending",
      checksumSha256: checksum,
      contentType: "application/pdf",
      s3Bucket: "phase3-mocked-bucket",
      s3Key,
      createdAt: new Date(),
      updatedAt: new Date()
    });

    console.log(
      "PASS C271: Isolated document created"
    );

    let s3ReadCount = 0;

    // Mock only the AWS network boundary.
    // The real processor still issues GetObjectCommand.
    const s3Client = {
      async send(command) {
        assert.ok(
          command instanceof GetObjectCommand
        );

        assert.equal(
          command.input.Bucket,
          "phase3-mocked-bucket"
        );

        assert.equal(
          command.input.Key,
          s3Key
        );

        s3ReadCount++;

        return {
          ContentLength: buffer.length,
          Body: {
            async transformToByteArray() {
              return new Uint8Array(buffer);
            }
          }
        };
      }
    };

    let embeddingCalls = 0;
    let auditCalls = 0;

    const processor = createDocumentProcessor({
      connectFn: async () => db,

      getClientFn: () => client,

      getDocumentFn: async (
        tenantId,
        requestedDocumentId
      ) => documents.findOne({
        tenantId,
        documentId: requestedDocumentId
      }),

      leaseRepositoryFactory:
        createDocumentProcessingLeaseRepository,

      commitRepositoryFactory:
        createFencedDocumentCommitRepository,

      s3Client,

      // Real Ollama embedding provider.
      embedFn: async texts => {
        embeddingCalls++;

        const result = await embedTexts(texts);

        assert.equal(
          result.dimensions,
          DIMENSIONS
        );

        return result;
      },

      // Avoid writing audit events into the
      // application's production audit collection.
      // Full audit persistence is tested separately.
      auditFn: async () => {
        auditCalls++;
      }
    });

    console.log(
      "C272: Running actual document processor..."
    );

    const result =
      await processor.processDocument({
        tenantId: TENANT,
        documentId,
        requestId
      });

    assert.equal(result.status, "processed");

    assert.equal(s3ReadCount, 1);

    console.log(
      "PASS C272: Document processed"
    );

    assert.ok(embeddingCalls >= 1);
    assert.equal(
      result.embedding_dimensions,
      DIMENSIONS
    );

    console.log(
      "PASS C273: Real Ollama embeddings generated"
    );

    const storedDocument =
      await documents.findOne({
        tenantId: TENANT,
        documentId
      });

    assert.equal(
      storedDocument.status,
      "processed"
    );

    const storedChunks =
      await chunkCollection.find({
        tenantId: TENANT,
        documentId
      }).toArray();

    assert.ok(storedChunks.length > 0);

    assert.equal(
      storedChunks.length,
      result.chunk_count
    );

    for (const chunk of storedChunks) {
      assert.ok(
        Array.isArray(chunk.embedding)
      );

      assert.equal(
        chunk.embedding.length,
        DIMENSIONS
      );

      assert.ok(
        chunk.embedding.every(Number.isFinite)
      );
    }

    console.log(
      "PASS C274: MongoDB fenced commit verified"
    );

    console.log(
      "PHASE3_PROCESSOR_INTEGRATION_PASSED",
      {
        documentId,
        chunks: storedChunks.length,
        dimensions:
          result.embedding_dimensions,
        embeddingCalls,
        auditCalls
      }
    );
  } catch (error) {
    testError = error;

    console.error(
      "PHASE3_PROCESSOR_INTEGRATION_FAILED",
      {
        name: error.name,
        message: error.message
      }
    );
  } finally {
    if (connected) {
      try {
        const dropped =
          await client.db(
            temporaryDatabase
          ).dropDatabase();

        assert.equal(
          dropped,
          true,
          "TEMP_DATABASE_DROP_NOT_CONFIRMED"
        );

        const listed =
          await client.db("admin")
            .admin()
            .listDatabases({
              nameOnly: true
            });

        const exists =
          listed.databases.some(
            item =>
              item.name ===
              temporaryDatabase
          );

        assert.equal(
          exists,
          false,
          "TEMP_DATABASE_STILL_EXISTS"
        );

        console.log(
          "TEMP_DATABASE_CLEANUP_CONFIRMED"
        );
      } catch (error) {
        cleanupError = error;

        console.error(
          "TEMP_DATABASE_CLEANUP_FAILED",
          {
            database: temporaryDatabase,
            message: error.message
          }
        );
      } finally {
        await client.close();
      }
    }
  }

  if (cleanupError) {
    throw new Error(
      "PHASE3_CLEANUP_REQUIRES_ATTENTION",
      { cause: cleanupError }
    );
  }

  if (testError) {
    throw testError;
  }
}

main().catch(error => {
  console.error(
    "PHASE3_PROCESSOR_TEST_FAILED",
    {
      name: error.name,
      message: error.message
    }
  );

  process.exitCode = 1;
});

