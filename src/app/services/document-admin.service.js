"use strict";

const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { s3 } = require("../../config/s3");

// Documents in these states are not being worked on and may be
// deleted. "processing" is refused so a worker never commits
// chunks for a document that was just deleted.
const DELETABLE = [
  "uploaded",
  "processed",
  "processing_failed",
  "upload_failed",
  "pending_upload"
];

function createDocumentAdminService(db, { s3Client = s3 } = {}) {
  const documents = db.collection("documents");
  const chunks = db.collection("document_chunks");

  async function list(tenantId) {
    return documents
      .find(
        { tenantId, status: { $ne: "deleted" } },
        {
          projection: {
            _id: 0,
            documentId: 1,
            originalName: 1,
            contentType: 1,
            sizeBytes: 1,
            uploadedBy: 1,
            status: 1,
            embeddingStatus: 1,
            chunkCount: 1,
            createdAt: 1,
            updatedAt: 1
          }
        }
      )
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
  }

  async function remove(tenantId, documentId, deletedBy) {
    const document = await documents.findOneAndUpdate(
      { tenantId, documentId, status: { $in: DELETABLE } },
      {
        $set: {
          status: "deleted",
          deletedBy,
          deletedAt: new Date(),
          updatedAt: new Date()
        }
      },
      { returnDocument: "before" }
    );

    if (!document) {
      const existing = await documents.findOne(
        { tenantId, documentId },
        { projection: { status: 1 } }
      );

      throw new Error(
        existing?.status === "processing"
          ? "DOCUMENT_BUSY"
          : "DOCUMENT_NOT_FOUND"
      );
    }

    // Retrieval already ignores non-"processed" documents, so the
    // status change above takes effect before cleanup finishes.
    const removed = await chunks.deleteMany({ tenantId, documentId });

    let storageDeleted = false;

    if (document.s3Bucket && document.s3Key) {
      try {
        await s3Client.send(new DeleteObjectCommand({
          Bucket: document.s3Bucket,
          Key: document.s3Key
        }));
        storageDeleted = true;
      } catch (error) {
        console.error("DOCUMENT_STORAGE_DELETE_FAILED", {
          document_id: documentId,
          error_type: error?.name || "Error"
        });
      }
    }

    return {
      documentId,
      previousStatus: document.status,
      chunksDeleted: removed.deletedCount,
      storageDeleted
    };
  }

  return Object.freeze({ list, remove });
}

module.exports = {
  createDocumentAdminService
};
