"use strict";

const config = require("../../config/env");
const { embedTexts } = require("../llm/embedding.provider");
const { searchChunks } = require("../../repositories/chunk.repository");
const { findDocumentsByIds } = require("../../repositories/document.repository");

// Finds the document chunks most relevant to a question.
async function retrieveChunks(query, { limit = config.rag.topK, documentId = null } = {}) {
  const embedded = await embedTexts([query]);

  const candidates = await searchChunks({
    queryVector: embedded.vectors[0],
    embeddingModel: embedded.model,
    limit,
    documentId
  });

  const relevant = candidates.filter(candidate => candidate.score >= config.rag.minScore);
  if (!relevant.length) return [];

  // Use only chunks whose document is still processed (not deleted or
  // re-indexed with a different embedding model).
  const documents = await findDocumentsByIds([...new Set(relevant.map(chunk => chunk.documentId))]);

  const usable = new Map(
    documents
      .filter(doc => doc.status === "processed" && doc.embeddingModel === embedded.model)
      .map(doc => [doc.documentId, doc])
  );

  return relevant
    .filter(chunk => usable.has(chunk.documentId))
    .map(chunk => ({
      documentId: chunk.documentId,
      documentName: usable.get(chunk.documentId).originalName,
      chunkIndex: chunk.chunkIndex,
      pageNumber: chunk.pageNumber,
      score: chunk.score,
      text: chunk.text
    }));
}

module.exports = { retrieveChunks };
