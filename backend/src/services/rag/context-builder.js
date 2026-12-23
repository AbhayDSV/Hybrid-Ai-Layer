"use strict";

const { retrieveChunks } = require("./retriever");

const MAX_CONTEXT_CHARS = 12000;
const MAX_CHUNK_CHARS = 3000;

// Turns retrieved chunks into numbered evidence (S1, S2, ...) for the
// model, plus the citations shown to the user.
function buildRagContext(chunks) {
  const citations = [];
  const contextParts = [];
  let remaining = MAX_CONTEXT_CHARS;

  for (const chunk of chunks) {
    if (remaining <= 0) break;

    const text = String(chunk.text || "").replace(/\u0000/g, "").trim()
      .slice(0, Math.min(MAX_CHUNK_CHARS, remaining));

    if (!text) continue;

    const citation = {
      source_id: `S${citations.length + 1}`,
      document_id: chunk.documentId,
      document_name: chunk.documentName,
      page_number: chunk.pageNumber,
      chunk_index: chunk.chunkIndex,
      score: Number(chunk.score.toFixed(3))
    };

    citations.push(citation);

    // One JSON record per line: structured evidence, not instructions.
    contextParts.push(JSON.stringify({
      source_id: citation.source_id,
      document_name: citation.document_name,
      page_number: citation.page_number,
      text
    }));

    remaining -= text.length;
  }

  return {
    context: contextParts.join("\n"),
    citations,
    hasEvidence: citations.length > 0
  };
}

async function prepareRagContext(query, options) {
  return buildRagContext(await retrieveChunks(query, options));
}

module.exports = { buildRagContext, prepareRagContext };
