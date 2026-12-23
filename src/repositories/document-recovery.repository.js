
const COLLECTION = "documents";

function createDocumentRecoveryRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const collection = db.collection(COLLECTION);

  async function findRecoveryCandidates({
    tenantId,
    limit = 25,
    afterId = null
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim()
    ) {
      throw new Error("TENANT_ID_REQUIRED");
    }

    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      throw new Error("INVALID_RECOVERY_LIMIT");
    }

    const filter = {
      tenantId,
      status: "uploaded",
      embeddingStatus: "pending",
      s3Key: { $type: "string", $ne: "" },
      checksumSha256: { $type: "string" }
    };

    // Continue from the last scanned MongoDB _id.
    // This prevents repeatedly reading the first batch.
    if (afterId !== null) {
      const { ObjectId } = require("mongodb");

      if (
        typeof afterId !== "string" ||
        !ObjectId.isValid(afterId) ||
        !/^[a-f0-9]{24}$/i.test(afterId)
      ) {
        throw new Error("INVALID_RECOVERY_CURSOR");
      }

      filter._id = {
        $gt: new ObjectId(afterId)
      };
    }

    const documents = await collection
      .find(filter, {
        projection: {
          _id: 1,
          tenantId: 1,
          documentId: 1,
          checksumSha256: 1,
          s3Bucket: 1,
          s3Key: 1,
          status: 1,
          embeddingStatus: 1
        }
      })
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();

    const candidates = [];

    for (const document of documents) {
      // Defense in depth: never trust the query alone.
      if (document.tenantId !== tenantId) continue;
      if (document.status !== "uploaded") continue;
      if (document.embeddingStatus !== "pending") continue;

      if (
        typeof document.documentId !== "string" ||
        !document.documentId
      ) {
        continue;
      }

      if (
        typeof document.checksumSha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(document.checksumSha256)
      ) {
        continue;
      }

      // Use the existing tenant-specific S3 key layout.
      const expectedPrefix =
        `tenants/${tenantId}/documents/${document.documentId}/`;

      if (
        document.s3Bucket !== process.env.S3_BUCKET ||
        typeof document.s3Key !== "string" ||
        !document.s3Key.startsWith(expectedPrefix)
      ) {
        continue;
      }

      candidates.push({
        tenantId,
        documentId: document.documentId,
        documentChecksum:
          document.checksumSha256.toLowerCase()
      });
    }

    return {
      candidates,
      // Cursor must represent the last scanned record,
      // even if some records failed validation.
      nextCursor: documents.length === limit
        ? documents[documents.length - 1]._id.toString()
        : null
    };
  }

  return {
    findRecoveryCandidates
  };
}

module.exports = {
  createDocumentRecoveryRepository
};

