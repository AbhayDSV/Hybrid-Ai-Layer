
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");

const ORIGINAL_DB = process.env.MONGODB_DB;
const REGION = "ap-south-1";
const MODEL = "nomic-embed-text:latest";
const INDEX = "rag_vector_index";

const TENANT = "phase3-rag-test";
const OTHER_TENANT = "phase3-foreign-tenant";

const dbName =
  "p3rag_" + crypto.randomBytes(6).toString("hex");

const documentId = crypto.randomUUID();
const secondDocumentId = crypto.randomUUID();
const foreignDocumentId = crypto.randomUUID();

const sourceText =
  "Phase 3 integration reference PHASE3-TEST-2026. " +
  "The Hybrid AI Gateway uses Ollama embeddings " +
  "with 768 dimensions for document retrieval.";

function verifyEnvironment() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("SQS_MUST_REMAIN_DISABLED");
  }

  if (
    !process.env.MONGODB_URI ||
    !ORIGINAL_DB
  ) {
    throw new Error("MONGODB_CONFIG_REQUIRED");
  }

  if (
    process.env.AWS_REGION &&
    process.env.AWS_REGION !== REGION
  ) {
    throw new Error("AWS_REGION_NOT_ALLOWED");
  }
}

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  verifyEnvironment();

  console.log("PHASE3_RAG_PREFLIGHT", {
    temporaryDatabase: dbName,
    model: MODEL,
    dimensions: 768,
    index: INDEX
  });

  if (!process.argv.includes("--apply")) {
    console.log("PHASE3_RAG_DRY_RUN");
    console.log("No database connections opened");
    return;
  }

  process.env.MONGODB_DB = dbName;
  process.env.OLLAMA_URL =
    "http://127.0.0.1:11434";
  process.env.EMBEDDING_MODEL = MODEL;
  process.env.RAG_VECTOR_INDEX = INDEX;
  process.env.RAG_MIN_SCORE = "0";

  // Require only after assigning the temporary DB.
  const {
    connectMongoDB,
    closeMongoDB
  } = require("../src/config/mongodb");

  const {
    embedTexts
  } = require("../src/providers/embedding.provider");

  const {
    retrieveContext
  } = require("../src/services/rag-retrieval.service");

  const {
    buildRagContext
  } = require("../src/services/rag-context.service");

  const cleanupClient = new MongoClient(
    process.env.MONGODB_URI,
    {
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 3
    }
  );

  let db;
  let testError = null;
  let cleanupError = null;
  let temporaryWriteAttempted = false;

  try {
    db = await connectMongoDB();

    assert.equal(db.databaseName, dbName);

    const docs = db.collection("documents");
    const chunks = db.collection("document_chunks");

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

    temporaryWriteAttempted = true;

    // C279: Real query/document embeddings.
    const texts = [
      sourceText,
      "This second document describes a different project.",
      "Foreign tenant confidential document."
    ];

    const embedded = await embedTexts(texts);

    assert.equal(embedded.model, MODEL);
    assert.equal(embedded.dimensions, 768);
    assert.equal(embedded.vectors.length, 3);

    console.log("PASS C279: Ollama embeddings");

    const now = new Date();

    await docs.insertMany([
      {
        tenantId: TENANT,
        documentId,
        originalName: "phase3-sample.pdf",
        status: "processed",
        embeddingStatus: "completed",
        embeddingModel: MODEL,
        chunkCount: 1,
        createdAt: now
      },
      {
        tenantId: TENANT,
        documentId: secondDocumentId,
        originalName: "other.pdf",
        status: "processed",
        embeddingStatus: "completed",
        embeddingModel: MODEL,
        chunkCount: 1,
        createdAt: now
      },
      {
        tenantId: OTHER_TENANT,
        documentId: foreignDocumentId,
        originalName: "foreign.pdf",
        status: "processed",
        embeddingStatus: "completed",
        embeddingModel: MODEL,
        chunkCount: 1,
        createdAt: now
      }
    ]);

    await chunks.insertMany(
      [
        [TENANT, documentId, texts[0], 0],
        [TENANT, secondDocumentId, texts[1], 1],
        [OTHER_TENANT, foreignDocumentId, texts[2], 2]
      ].map(([tenantId, id, text, i]) => ({
        tenantId,
        documentId: id,
        chunkIndex: 0,
        pageNumber: 1,
        text,
        embedding: embedded.vectors[i],
        embeddingModel: MODEL,
        dimensions: 768,
        createdAt: now
      }))
    );

    // Create an actual Atlas Vector Search index.
    // This is scoped to the temporary database.
    await chunks.createSearchIndex({
      name: INDEX,
      type: "vectorSearch",
      definition: {
        fields: [
          {
            type: "vector",
            path: "embedding",
            numDimensions: 768,
            similarity: "cosine"
          },
          {
            type: "filter",
            path: "tenantId"
          },
          {
            type: "filter",
            path: "documentId"
          },
          {
            type: "filter",
            path: "embeddingModel"
          }
        ]
      }
    });

    console.log("ATLAS_VECTOR_INDEX_CREATED");

    // Wait for Atlas index readiness.
    let ready = false;

    for (let attempt = 0; attempt < 60; attempt++) {
      const indexes = await chunks
        .listSearchIndexes()
        .toArray();

      const index = indexes.find(
        entry => entry.name === INDEX
      );

      if (
        index?.status === "READY" ||
        index?.queryable === true
      ) {
        ready = true;
        break;
      }

      await sleep(2000);
    }

    assert.ok(
      ready,
      "ATLAS_VECTOR_INDEX_NOT_READY"
    );

    console.log("ATLAS_VECTOR_INDEX_READY");

    // Actual production retrieval service.
    const query =
      "What embedding dimensions does " +
      "the Hybrid AI Gateway use?";

    let retrieval = null;

    // Allow newly indexed chunks time to become
    // visible to Atlas Vector Search.
    for (let attempt = 0; attempt < 15; attempt++) {
      retrieval = await retrieveContext({
        query,
        tenantId: TENANT,
        documentId,
        requestId: crypto.randomUUID(),
        limit: 5
      });

      if (retrieval.results_count > 0) break;

      await sleep(2000);
    }

    assert.ok(
      retrieval.results_count > 0,
      "AUTHORIZED_EVIDENCE_NOT_FOUND"
    );

    // C280: Authorized document retrieved.
    assert.ok(
      retrieval.results.every(
        item => item.document_id === documentId
      )
    );

    assert.ok(
      retrieval.results.some(
        item => item.text.includes(
          "PHASE3-TEST-2026"
        )
      )
    );

    console.log(
      "PASS C280: Authorized vector retrieval"
    );

    // C281: Foreign tenant cannot use this
    // document ID to access evidence.
    await assert.rejects(
      retrieveContext({
        query,
        tenantId: OTHER_TENANT,
        documentId,
        requestId: crypto.randomUUID(),
        limit: 5
      }),
      /DOCUMENT_NOT_AVAILABLE/
    );

    console.log(
      "PASS C281: Foreign tenant rejected"
    );

    // C282: Wrong document must not appear
    // when a document scope was requested.
    assert.ok(
      retrieval.results.every(
        item =>
          item.document_id !== secondDocumentId &&
          item.document_id !== foreignDocumentId
      )
    );

    console.log(
      "PASS C282: Document scope enforced"
    );

    // C283: Build actual RAG context.
    const context = buildRagContext(
      retrieval.results
    );

    assert.equal(context.hasEvidence, true);
    assert.ok(context.evidenceCount > 0);
    assert.ok(context.context.includes(
      "PHASE3-TEST-2026"
    ));

    console.log(
      "PASS C283: RAG context constructed"
    );

    // C284: Citations map to actual evidence.
    assert.equal(
      context.citations.length,
      context.evidenceCount
    );

    for (const [i, citation] of
      context.citations.entries()) {
      assert.equal(
        citation.source_id,
        `S${i + 1}`
      );

      assert.equal(
        citation.document_id,
        documentId
      );

      assert.equal(
        citation.document_name,
        "phase3-sample.pdf"
      );

      assert.equal(citation.page_number, 1);
      assert.equal(citation.chunk_index, 0);
    }

    console.log(
      "PASS C284: Source citations verified"
    );

    console.log("PHASE3_RAG_RETRIEVAL_PASSED");

  } catch (error) {
    testError = error;

    console.error("PHASE3_RAG_TEST_FAILED", {
      name: error.name,
      message: error.message
    });

  } finally {
    try {
      await closeMongoDB();
    } catch (error) {
      cleanupError = error;
    }

    if (temporaryWriteAttempted) {
      try {
        await cleanupClient.connect();

        const dropped = await cleanupClient
          .db(dbName)
          .dropDatabase();

        assert.equal(dropped, true);

        const listing = await cleanupClient
          .db("admin")
          .admin()
          .listDatabases({
            nameOnly: true
          });

        assert.ok(
          !listing.databases.some(
            item => item.name === dbName
          )
        );

        console.log(
          "PASS C286: Atlas cleanup confirmed"
        );

      } catch (error) {
        cleanupError = error;

        console.error(
          "ATLAS_TEMP_CLEANUP_FAILED",
          {
            database: dbName,
            message: error.message
          }
        );
      }
    }

    await cleanupClient.close();
  }

  if (cleanupError) {
    throw new Error(
      "PHASE3_RAG_CLEANUP_REQUIRES_ATTENTION",
      { cause: cleanupError }
    );
  }

  if (testError) throw testError;
}

main().catch(error => {
  console.error("PHASE3_RAG_ERROR", {
    name: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

