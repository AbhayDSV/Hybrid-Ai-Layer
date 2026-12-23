const { connectMongoDB } = require("../config/mongodb");

async function replaceDocumentChunks({
  tenantId,
  documentId,
  chunks,
  embeddingModel,
  dimensions
}) {
  if (!tenantId || !documentId || !chunks.length) {
    throw new Error("INVALID_CHUNK_DATA");
  }

  const db = await connectMongoDB();
  const collection = db.collection("document_chunks");

  // Write chunks idempotently for this document.
  // The document remains unavailable for RAG until
  // processing is marked complete.
  for (const chunk of chunks) {
    await collection.updateOne(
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
          updatedAt: new Date()
        },
        $setOnInsert: {
          tenantId,
          documentId,
          chunkIndex: chunk.chunkIndex,
          createdAt: new Date()
        }
      },
      { upsert: true }
    );
  }

  await collection.deleteMany({
    tenantId,
    documentId,
    chunkIndex: { $gte: chunks.length }
  });

  return chunks.length;
}

module.exports = { replaceDocumentChunks };
