
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");

const { MongoClient } = require("mongodb");

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} = require("@aws-sdk/client-s3");

const REGION = "ap-south-1";
const TENANT = "phase3-live-e2e-test";
const MODEL = "nomic-embed-text:latest";
const FILE = "test-files/phase3-sample.pdf";

function checkEnvironment() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("SQS_MUST_REMAIN_DISABLED");
  }

  if (
    !process.env.MONGODB_URI ||
    !process.env.MONGODB_DB
  ) {
    throw new Error("MONGODB_CONFIGURATION_REQUIRED");
  }

  if (
    process.env.AWS_REGION &&
    process.env.AWS_REGION !== REGION
  ) {
    throw new Error("AWS_REGION_NOT_ALLOWED");
  }

  const bucket = process.env.PHASE3_TEST_S3_BUCKET;

  if (
    !bucket ||
    bucket === process.env.S3_BUCKET ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
  ) {
    throw new Error(
      "EXPLICIT_PHASE3_TEST_BUCKET_REQUIRED"
    );
  }

  if (
    process.env.PHASE3_E2E_CONFIRM_BUCKET !== bucket
  ) {
    throw new Error(
      "TEST_BUCKET_CONFIRMATION_REQUIRED"
    );
  }

  return bucket;
}

async function main() {
  const bucket = checkEnvironment();

  const bytes = await fs.readFile(FILE);

  assert.ok(
    bytes.length > 0 &&
    bytes.length <= 10 * 1024 * 1024
  );

  const checksum = crypto
    .createHash("sha256")
    .update(bytes)
    .digest("hex");

  const documentId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  const dbName =
    "p3live_" +
    crypto.randomBytes(6).toString("hex");

  const key =
    `phase3-isolated-test/${documentId}.pdf`;

  console.log("PHASE3_E2E_PREFLIGHT", {
    bucket,
    key,
    dbName,
    bytes: bytes.length,
    region: REGION
  });

  // No AWS or MongoDB connections in dry-run mode.
  if (!process.argv.includes("--apply")) {
    console.log(
      "PHASE3_E2E_DRY_RUN: no AWS or MongoDB calls"
    );
    return;
  }

  // The embedding provider reads these values
  // when the module is loaded.
  process.env.OLLAMA_URL =
    "http://127.0.0.1:11434";

  process.env.EMBEDDING_MODEL = MODEL;

  const {
    createDocumentProcessor
  } = require(
    "../src/services/document-processor"
  );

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
  } = require(
    "../src/providers/embedding.provider"
  );

  const s3 = new S3Client({
    region: REGION,
    maxAttempts: 1
  });

  const mongo = new MongoClient(
    process.env.MONGODB_URI,
    {
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 3
    }
  );

  let connected = false;
  let uploadAttempted = false;

  let testError = null;
  let cleanupError = null;

  try {
    // Connect to Atlas before uploading test data.
    await mongo.connect();
    connected = true;

    const db = mongo.db(dbName);

    const docs = db.collection("documents");
    const chunks =
      db.collection("document_chunks");

    await docs.createIndex(
      { tenantId: 1, documentId: 1 },
      { unique: true }
    );

    await chunks.createIndex(
      {
        tenantId: 1,
        documentId: 1,
        chunkIndex: 1
      },
      { unique: true }
    );

    await docs.insertOne({
      tenantId: TENANT,
      documentId,
      status: "uploaded",
      embeddingStatus: "pending",
      checksumSha256: checksum,
      contentType: "application/pdf",
      s3Bucket: bucket,
      s3Key: key,
      createdAt: new Date(),
      updatedAt: new Date()
    });

    console.log(
      "PASS E2E-1: isolated Atlas document prepared"
    );

    // Upload the actual PDF to dedicated AWS S3.
    uploadAttempted = true;

    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bytes,
        ContentType: "application/pdf",
        Metadata: {
          "phase3-test": "true",
          sha256: checksum
        }
      })
    );

    console.log(
      "PASS E2E-2: PDF uploaded to dedicated AWS S3 bucket"
    );

    let getCount = 0;

    // Real AWS S3 client, restricted to reading
    // this integration test's own object.
    const readOnlyS3 = {
      send(command, options) {
        if (
          !(command instanceof GetObjectCommand) ||
          command.input.Bucket !== bucket ||
          command.input.Key !== key
        ) {
          throw new Error(
            "TEST_S3_READ_SCOPE_VIOLATION"
          );
        }

        getCount++;

        return s3.send(command, options);
      }
    };

    let auditCount = 0;

    const processor = createDocumentProcessor({
      // All database operations use the
      // temporary Atlas database.
      connectFn: async () => db,

      getClientFn: () => mongo,

      getDocumentFn: (
        tenantId,
        id
      ) => docs.findOne({
        tenantId,
        documentId: id
      }),

      leaseRepositoryFactory:
        createDocumentProcessingLeaseRepository,

      commitRepositoryFactory:
        createFencedDocumentCommitRepository,

      s3Client: readOnlyS3,

      // Actual local Ollama embedding provider.
      embedFn: embedTexts,

      // Persist test audit events only inside
      // the temporary database.
      auditFn: async ({
        tenantId,
        requestId,
        event,
        status
      }) => {
        if (tenantId !== TENANT) {
          throw new Error(
            "AUDIT_TENANT_VIOLATION"
          );
        }

        auditCount++;

        await db.collection(
          "phase3_e2e_audit"
        ).insertOne({
          tenantId,
          requestId,
          event,
          status,
          loggedAt: new Date()
        });
      }
    });

    // Execute the existing document processor.
    const result =
      await processor.processDocument({
        tenantId: TENANT,
        documentId,
        requestId
      });

    assert.equal(result.status, "processed");
    assert.equal(getCount, 1);

    assert.equal(
      result.embedding_dimensions,
      768
    );

    console.log(
      "PASS E2E-3: live S3 download, checksum, extraction and Ollama embeddings"
    );

    // Verify the actual MongoDB commit.
    const stored = await docs.findOne({
      tenantId: TENANT,
      documentId
    });

    assert.equal(stored?.status, "processed");

    const storedChunks = await chunks
      .find({
        tenantId: TENANT,
        documentId
      })
      .sort({ chunkIndex: 1 })
      .toArray();

    assert.equal(
      storedChunks.length,
      result.chunk_count
    );

    assert.ok(storedChunks.length > 0);

    assert.ok(
      storedChunks.every(chunk =>
        typeof chunk.text === "string" &&
        chunk.text.trim() &&
        Array.isArray(chunk.embedding) &&
        chunk.embedding.length === 768 &&
        chunk.embedding.every(Number.isFinite)
      )
    );

    console.log(
      "PASS E2E-4: actual fenced MongoDB commit and 768-dimensional chunks",
      {
        chunks: storedChunks.length
      }
    );

    // Check tenant-scoped database access.
    const foreign = await chunks.find({
      tenantId: "phase3-unauthorized-tenant",
      documentId
    }).toArray();

    assert.equal(foreign.length, 0);

    assert.ok(auditCount >= 1);

    const auditStored =
      await db.collection(
        "phase3_e2e_audit"
      ).countDocuments({
        tenantId: TENANT,
        requestId
      });

    assert.equal(
      auditStored,
      auditCount
    );

    console.log(
      "PASS E2E-5: tenant-scoped DB lookup and test audit persistence",
      {
        auditEvents: auditStored
      }
    );

    console.log(
      "PHASE3_LIVE_PROCESSOR_E2E_SUCCESS"
    );

  } catch (error) {
    testError = error;

    console.error(
      "PHASE3_LIVE_PROCESSOR_E2E_FAILED",
      {
        name: error.name,
        message: error.message
      }
    );

  } finally {
    // Cleanup S3 test object.
    if (uploadAttempted) {
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: key
          })
        );

        try {
          await s3.send(
            new HeadObjectCommand({
              Bucket: bucket,
              Key: key
            })
          );

          throw new Error(
            "S3_OBJECT_STILL_VISIBLE"
          );

        } catch (error) {
          if (
            error.message ===
              "S3_OBJECT_STILL_VISIBLE" ||
            (
              error.$metadata?.httpStatusCode !== 404 &&
              error.name !== "NotFound" &&
              error.name !== "NoSuchKey"
            )
          ) {
            throw error;
          }
        }

        console.log(
          "PASS E2E-6: S3 current object deleted"
        );

      } catch (error) {
        cleanupError = error;

        console.error(
          "S3_CLEANUP_FAILED",
          {
            bucket,
            key,
            error: error.message
          }
        );
      }
    }

    // Cleanup temporary Atlas database.
    if (connected) {
      try {
        const dropped =
          await mongo.db(
            dbName
          ).dropDatabase();

        assert.equal(dropped, true);

        const names =
          await mongo.db("admin")
            .admin()
            .listDatabases({
              nameOnly: true
            });

        assert.ok(
          !names.databases.some(
            item => item.name === dbName
          )
        );

        console.log(
          "PASS E2E-7: temporary Atlas database removed"
        );

      } catch (error) {
        cleanupError =
          cleanupError || error;

        console.error(
          "ATLAS_CLEANUP_FAILED",
          {
            dbName,
            error: error.message
          }
        );
      }

      await mongo.close();
    }

    s3.destroy();
  }

  if (cleanupError) {
    throw new Error(
      "PHASE3_E2E_CLEANUP_REQUIRES_ATTENTION",
      { cause: cleanupError }
    );
  }

  if (testError) {
    throw testError;
  }
}

main().catch(error => {
  console.error(
    "PHASE3_E2E_ERROR",
    {
      name: error.name,
      message: error.message
    }
  );

  process.exitCode = 1;
});

