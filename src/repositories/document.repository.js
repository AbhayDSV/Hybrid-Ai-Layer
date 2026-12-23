const crypto = require("node:crypto");
const { connectMongoDB } = require("../config/mongodb");

async function initializeDocumentIndexes() {
  const db = await connectMongoDB();

  await db.collection("documents").createIndex(
    { tenantId: 1, documentId: 1 },
    { unique: true }
  );

  await db.collection("documents").createIndex(
    { tenantId: 1, status: 1, createdAt: -1 }
  );

  await db.collection("document_chunks").createIndex(
    { tenantId: 1, documentId: 1, chunkIndex: 1 },
    { unique: true }
  );

  await db.collection("ai_audit_logs").createIndex(
    { tenantId: 1, requestId: 1, timestamp: -1 }
  );
}

async function createDocumentMetadata({
  tenantId,
  originalName,
  contentType,
  sizeBytes,
  uploadedBy,
  checksum
}) {
  if (
    !tenantId ||
    !uploadedBy ||
    !originalName ||
    !contentType ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0
  ) {
    throw new Error("Invalid document metadata");
  }

  const db = await connectMongoDB();
  const documentId = crypto.randomUUID();

  const document = {
    documentId,
    tenantId,
    originalName,
    contentType,
    sizeBytes,
    uploadedBy,
    checksumSha256: checksum || null,

    s3Bucket: process.env.S3_BUCKET,
    s3Key: null,
    s3VersionId: null,

    status: "pending_upload",
    embeddingStatus: "pending",

    createdAt: new Date(),
    updatedAt: new Date()
  };

  await db.collection("documents").insertOne(document);

  return {
    documentId,
    status: document.status
  };
}

async function markDocumentUploaded({
  tenantId,
  documentId,
  s3Key,
  s3VersionId
}) {
  const db = await connectMongoDB();

  const result = await db.collection("documents").updateOne(
    {
      tenantId,
      documentId,
      status: "pending_upload"
    },
    {
      $set: {
        s3Key,
        s3VersionId: s3VersionId || null,
        status: "uploaded",
        updatedAt: new Date()
      }
    }
  );

  if (result.matchedCount !== 1) {
    throw new Error("DOCUMENT_STATUS_UPDATE_FAILED");
  }
}

async function markDocumentFailed({
  tenantId,
  documentId
}) {
  const db = await connectMongoDB();

  await db.collection("documents").updateOne(
    {
      tenantId,
      documentId,
      status: "pending_upload"
    },
    {
      $set: {
        status: "upload_failed",
        updatedAt: new Date()
      }
    }
  );
}

async function getDocument(tenantId, documentId) {
  if (!tenantId || !documentId) {
    throw new Error("Tenant and document ID required");
  }

  const db = await connectMongoDB();

  return db.collection("documents").findOne(
    { tenantId, documentId },
    { projection: { _id: 0 } }
  );
}

async function listDocuments(tenantId, limit = 20) {
  const db = await connectMongoDB();

  return db.collection("documents")
    .find(
      { tenantId },
      {
        projection: {
          _id: 0,
          s3Bucket: 0,
          s3Key: 0,
          s3VersionId: 0
        }
      }
    )
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 50))
    .toArray();
}

async function startDocumentProcessing(tenantId, documentId) {
  const db = await connectMongoDB();

  const result = await db.collection("documents").updateOne(
    {
      tenantId,
      documentId,
      status: { $in: ["uploaded", "processing_failed"] }
    },
    {
      $set: {
        status: "processing",
        embeddingStatus: "processing",
        processingStartedAt: new Date(),
        updatedAt: new Date()
      },
      $unset: {
        processingError: ""
      }
    }
  );

  return result.modifiedCount === 1;
}

async function completeDocumentProcessing({
  tenantId,
  documentId,
  chunkCount,
  embeddingModel,
  dimensions
}) {
  const db = await connectMongoDB();

  const result = await db.collection("documents").updateOne(
    { tenantId, documentId, status: "processing" },
    {
      $set: {
        status: "processed",
        embeddingStatus: "completed",
        chunkCount,
        embeddingModel,
        embeddingDimensions: dimensions,
        processedAt: new Date(),
        updatedAt: new Date()
      }
    }
  );

  if (result.matchedCount !== 1) {
    throw new Error("PROCESSING_STATUS_UPDATE_FAILED");
  }
}

async function failDocumentProcessing({
  tenantId,
  documentId,
  reason
}) {
  const db = await connectMongoDB();

  await db.collection("documents").updateOne(
    { tenantId, documentId, status: "processing" },
    {
      $set: {
        status: "processing_failed",
        embeddingStatus: "failed",
        processingError: reason,
        updatedAt: new Date()
      }
    }
  );
}

module.exports = {
  initializeDocumentIndexes,
  createDocumentMetadata,
  markDocumentUploaded,
  markDocumentFailed,
  getDocument,
  listDocuments,
  startDocumentProcessing,
  completeDocumentProcessing,
  failDocumentProcessing
};