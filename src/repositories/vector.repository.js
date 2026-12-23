const { connectMongoDB } = require("../config/mongodb");

async function searchVectors({
  tenantId,
  queryVector,
  embeddingModel,
  limit = 5,
  documentId = null
}) {
  if (
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof embeddingModel !== "string" ||
    !embeddingModel.trim()
  ) {
    throw new Error("INVALID_VECTOR_SEARCH_CONTEXT");
  }

  if (
    !Array.isArray(queryVector) ||
    !queryVector.length ||
    !queryVector.every(Number.isFinite)
  ) {
    throw new Error("INVALID_QUERY_VECTOR");
  }

  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10
  ) {
    throw new Error("INVALID_SEARCH_LIMIT");
  }

  const db = await connectMongoDB();

  const filter = {
    tenantId,
    embeddingModel
  };

  if (documentId) {
    filter.documentId = documentId;
  }

  const numCandidates = Math.max(limit * 20, 100);

  const pipeline = [
    {
      $vectorSearch: {
        index:
          process.env.RAG_VECTOR_INDEX || "rag_vector_index",
        path: "embedding",
        queryVector,
        numCandidates,
        limit,
        filter
      }
    },
    {
      $project: {
        _id: 0,
        tenantId: 1,
        documentId: 1,
        chunkIndex: 1,
        pageNumber: 1,
        text: 1,
        embeddingModel: 1,
        score: {
          $meta: "vectorSearchScore"
        }
      }
    }
  ];

  return db.collection("document_chunks")
    .aggregate(pipeline)
    .toArray();
}

module.exports = { searchVectors };
