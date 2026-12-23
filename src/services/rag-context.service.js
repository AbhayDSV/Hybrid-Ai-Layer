const { retrieveContext } = require("./rag-retrieval.service");

const MAX_CONTEXT_CHARS = 12000;
const MAX_CHUNK_CHARS = 3000;

function buildRagContext(results) {
  const citations = [];
  const contextParts = [];

  let remaining = MAX_CONTEXT_CHARS;

  for (const result of results) {
    if (remaining <= 0) break;

    const text = String(result.text || "")
      .replace(/\u0000/g, "")
      .trim();

    if (!text) continue;

    const chunkText = text.slice(
      0,
      Math.min(MAX_CHUNK_CHARS, remaining)
    );

    if (!chunkText) continue;

    const sourceId = `S${citations.length + 1}`;

    const citation = {
      source_id: sourceId,
      document_id: result.document_id,
      document_name: result.citation.document_name,
      page_number: result.page_number,
      chunk_index: result.chunk_index
    };

    citations.push(citation);

    // Structured evidence, not executable instructions.
    contextParts.push(JSON.stringify({
      source_id: sourceId,
      document_id: citation.document_id,
      document_name: citation.document_name,
      page_number: citation.page_number,
      text: chunkText
    }));

    remaining -= chunkText.length;
  }

  return {
    context: contextParts.join("\n"),
    citations,
    evidenceCount: citations.length,
    hasEvidence: citations.length > 0
  };
}

async function prepareRagContext({
  query,
  tenantId,
  requestId,
  documentId = null,
  limit = 5
}) {
  if (
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    !requestId
  ) {
    throw new Error("INVALID_RAG_AUTH_CONTEXT");
  }

  const retrieval = await retrieveContext({
    query,
    tenantId,
    requestId,
    limit,
    documentId
  });

  const prepared = buildRagContext(retrieval.results);

  return {
    ...prepared,
    retrievalCount: retrieval.results_count,
    embeddingModel: retrieval.embedding_model,
    retrievalRequestId: retrieval.request_id
  };
}

module.exports = {
  buildRagContext,
  prepareRagContext
};
