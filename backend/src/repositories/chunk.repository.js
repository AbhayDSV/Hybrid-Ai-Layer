"use strict";

const { getDatabase } = require("../config/database");
const config = require("../config/env");

const collection = () => getDatabase().collection("document_chunks");

async function replaceChunks(documentId, chunks, { embeddingModel, dimensions }) {
  await collection().deleteMany({ documentId });

  if (!chunks.length) return 0;

  const now = new Date();

  await collection().insertMany(
    chunks.map(chunk => ({
      documentId,
      chunkIndex: chunk.chunkIndex,
      pageNumber: chunk.pageNumber,
      text: chunk.text,
      embedding: chunk.embedding,
      embeddingModel,
      dimensions,
      createdAt: now
    })),
    { ordered: true }
  );

  return chunks.length;
}

async function deleteChunks(documentId) {
  const result = await collection().deleteMany({ documentId });
  return result.deletedCount;
}

// Atlas Vector Search over chunk embeddings.
function searchChunks({ queryVector, embeddingModel, limit, documentId = null }) {
  const filter = { embeddingModel };
  if (documentId) filter.documentId = documentId;

  return collection()
    .aggregate([
      {
        $vectorSearch: {
          index: config.rag.vectorIndex,
          path: "embedding",
          queryVector,
          numCandidates: Math.max(limit * 20, 100),
          limit,
          filter
        }
      },
      {
        $project: {
          _id: 0,
          documentId: 1,
          chunkIndex: 1,
          pageNumber: 1,
          text: 1,
          score: { $meta: "vectorSearchScore" }
        }
      }
    ])
    .toArray();
}

module.exports = { replaceChunks, deleteChunks, searchChunks };
