
"use strict";

function createFencedDocumentCommitRepository({
  db,
  client
} = {}) {
  if (
    !db ||
    typeof db.collection !== "function" ||
    !client ||
    typeof client.startSession !== "function"
  ) {
    throw new Error("FENCED_COMMIT_DEPENDENCIES_REQUIRED");
  }

  const documents = db.collection("documents");
  const chunksCollection = db.collection("document_chunks");

  async function commitProcessed({
    tenantId,
    documentId,
    token,
    chunks,
    embeddingModel,
    dimensions
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      typeof documentId !== "string" ||
      !documentId.trim() ||
      typeof token !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(token)
    ) {
      throw new Error("FENCED_COMMIT_IDENTITY_INVALID");
    }

    if (
      !Array.isArray(chunks) ||
      chunks.length === 0 ||
      chunks.length > 1000 ||
      typeof embeddingModel !== "string" ||
      !embeddingModel.trim() ||
      !Number.isSafeInteger(dimensions) ||
      dimensions < 1
    ) {
      throw new Error("FENCED_COMMIT_DATA_INVALID");
    }

    // Require contiguous, unique chunk indices.
    // Do not assume array order is correct.
    const ordered = [...chunks].sort(
      (a, b) => a.chunkIndex - b.chunkIndex
    );

    for (let i = 0; i < ordered.length; i++) {
      const chunk = ordered[i];

      if (
        !chunk ||
        chunk.chunkIndex !== i ||
        typeof chunk.text !== "string" ||
        !chunk.text.trim() ||
        !Array.isArray(chunk.embedding) ||
        chunk.embedding.length !== dimensions ||
        !chunk.embedding.every(Number.isFinite)
      ) {
        throw new Error("FENCED_COMMIT_CHUNK_INVALID");
      }
    }

    const session = client.startSession();

    try {
      return await session.withTransaction(
        async () => {
          const now = new Date();

          // This is a conditional WRITE, not a read.
          // It establishes a transaction write conflict
          // with concurrent ownership changes.
          const ownership = await documents.updateOne(
            {
              tenantId,
              documentId,
              status: "processing",
              processingToken: token,
              processingLeaseUntil: { $gt: now }
            },
            {
              $set: {
                updatedAt: now
              }
            },
            { session }
          );

          if (ownership.matchedCount !== 1) {
            throw new Error("PROCESSING_LEASE_NOT_OWNED");
          }

          // All chunk updates are in the same transaction.
          for (const chunk of ordered) {
            await chunksCollection.updateOne(
              {
                tenantId,
                documentId,
                chunkIndex: chunk.chunkIndex
              },
              {
                $set: {
                  text: chunk.text,
                  pageNumber: chunk.pageNumber,
                  embedding: chunk.embedding,
                  embeddingModel,
                  dimensions,
                  updatedAt: now
                },
                $setOnInsert: {
                  tenantId,
                  documentId,
                  chunkIndex: chunk.chunkIndex,
                  createdAt: now
                }
              },
              {
                session,
                upsert: true
              }
            );
          }

          await chunksCollection.deleteMany(
            {
              tenantId,
              documentId,
              chunkIndex: { $gte: ordered.length }
            },
            { session }
          );

          // Confirm ownership and expiry again, inside
          // the transaction, before marking the document
          // visible to RAG.
          const finishTime = new Date();

          const completed = await documents.updateOne(
            {
              tenantId,
              documentId,
              status: "processing",
              processingToken: token,
              processingLeaseUntil: { $gt: finishTime }
            },
            {
              $set: {
                status: "processed",
                embeddingStatus: "completed",
                lastProcessingToken: token,
                chunkCount: ordered.length,
                embeddingModel,
                embeddingDimensions: dimensions,
                processedAt: finishTime,
                updatedAt: finishTime
              },
              $unset: {
                processingToken: "",
                processingLeaseUntil: ""
              }
            },
            { session }
          );

          if (completed.matchedCount !== 1) {
            throw new Error("PROCESSING_LEASE_NOT_OWNED");
          }

          return {
            tenantId,
            documentId,
            status: "processed",
            chunkCount: ordered.length,
            embeddingModel,
            dimensions
          };
        },
        {
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
          readPreference: "primary",
          maxCommitTimeMS: 10000
        }
      );
    } finally {
      await session.endSession();
    }
  }

  return { commitProcessed };
}

module.exports = {
  createFencedDocumentCommitRepository
};

