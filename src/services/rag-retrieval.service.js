const crypto = require("node:crypto");

const { embedTexts } =
  require("../providers/embedding.provider");

const { searchVectors } =
  require("../repositories/vector.repository");

const { getDocument } =
  require("../repositories/document.repository");

const { saveAuditEvent } =
  require("../repositories/audit.repository");

function hashQuery(query) {
  return crypto
    .createHash("sha256")
    .update(query)
    .digest("hex");
}

async function retrieveContext({
  query,
  tenantId,
  requestId,
  limit = 5,
  documentId = null
}) {
  const start = Date.now();

  if (
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 8000 ||
    !tenantId ||
    !requestId
  ) {
    throw new Error("INVALID_RAG_REQUEST");
  }

  const normalizedQuery = query.trim();

  const audit = async (event, status, details = {}) => {
    await saveAuditEvent({
      tenantId,
      requestId,
      event,
      provider: "rag",
      model:
        process.env.EMBEDDING_MODEL || "nomic-embed-text",
      status,
      durationMs: Date.now() - start,
      details
    });
  };

  // Persist start event before embedding/search.
  await audit("RAG_RETRIEVAL_STARTED", "started", {
    queryHash: hashQuery(normalizedQuery),
    requestedLimit: limit,
    documentId
  });

  try {
    if (documentId) {
      const requestedDocument = await getDocument(
        tenantId,
        documentId
      );

      // if (
      //   !requestedDocument ||
      //   requestedDocument.status !== "processed"
      // ) {
      //   throw new Error("DOCUMENT_NOT_AVAILABLE");
      // }
//       if (
//   !requestedDocument ||
//   requestedDocument.tenantId !== tenantId ||
//   requestedDocument.status !== "processed"
// ) {
//   throw new Error("DOCUMENT_NOT_AVAILABLE");
// }

if (
  !requestedDocument ||
  requestedDocument.tenantId !== tenantId ||
  requestedDocument.documentId !== documentId ||
  requestedDocument.status !== "processed"
) {
  throw new Error("DOCUMENT_NOT_AVAILABLE");
}
    }

    // Generate embedding using the same local model
    // used during document ingestion.
    const embedded = await embedTexts([normalizedQuery]);

    await audit("RAG_QUERY_EMBEDDED", "success", {
      dimensions: embedded.dimensions,
      embeddingModel: embedded.model
    });

    const candidates = await searchVectors({
      tenantId,
      queryVector: embedded.vectors[0],
      embeddingModel: embedded.model,
      limit,
      documentId
    });

    const minScore = Number(
      process.env.RAG_MIN_SCORE || 0.65
    );

    if (!Number.isFinite(minScore)) {
      throw new Error("INVALID_RAG_SCORE_THRESHOLD");
    }

    const results = [];

    // Verify candidate documents after vector retrieval.
    const documentCache = new Map();

    for (const candidate of candidates) {

      if (
  candidate.tenantId !== undefined &&
  candidate.tenantId !== tenantId
) {
  continue;
}

if (
  documentId &&
  candidate.documentId !== documentId
) {
  continue;
}
      
      if (candidate.score < minScore) continue;

      let document = documentCache.get(candidate.documentId);

      if (document === undefined) {
        document = await getDocument(
          tenantId,
          candidate.documentId
        );

        documentCache.set(candidate.documentId, document);
      }

      // if (
      //   !document ||
      //   document.status !== "processed" ||
      //   document.embeddingModel !== embedded.model
      // ) {
      //   continue;
      // }

      if (
  !document ||
  document.tenantId !== tenantId ||
  document.documentId !== candidate.documentId ||
  document.status !== "processed" ||
  document.embeddingModel !== embedded.model
) {
  continue;
}

      results.push({
        document_id: candidate.documentId,
        chunk_index: candidate.chunkIndex,
        page_number: candidate.pageNumber,
        score: candidate.score,
        text: candidate.text,
        citation: {
          document_id: document.documentId,
          document_name: document.originalName,
          page_number: candidate.pageNumber,
          chunk_index: candidate.chunkIndex
        }
      });
    }

    await audit("RAG_RETRIEVAL_COMPLETED", "success", {
      candidatesCount: candidates.length,
      resultsCount: results.length,
      documentIds: [
        ...new Set(results.map(r => r.document_id))
      ],
      durationMs: Date.now() - start
    });

    return {
      request_id: requestId,
      query: normalizedQuery,
      results_count: results.length,
      embedding_model: embedded.model,
      results
    };

  } catch (error) {
    try {
      await audit("RAG_RETRIEVAL_FAILED", "failed", {
        errorType: error.name
      });
    } catch (auditError) {
      console.error("RAG audit persistence failed", {
        request_id: requestId,
        error_type: auditError.name
      });
    }

    throw error;
  }
}

module.exports = { retrieveContext };
