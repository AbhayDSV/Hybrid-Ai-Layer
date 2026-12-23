require("dotenv").config();

const crypto = require("node:crypto");

const { prepareRagContext } =
  require("../src/services/rag-context.service");

const { closeMongoDB } =
  require("../src/config/mongodb");

async function main() {
  const query = process.argv[2];
  const documentId = process.argv[3] || null;

  if (!query || !query.trim()) {
    throw new Error(
      'Usage: node scripts/test-rag-context.js "QUESTION" [DOCUMENT_ID]'
    );
  }

  const tenantId = process.env.DEV_TENANT_ID;

  if (!tenantId) {
    throw new Error("DEV_TENANT_ID is missing");
  }

  const requestId = crypto.randomUUID();

  const result = await prepareRagContext({
    query,
    tenantId,
    requestId,
    documentId,
    limit: 5
  });

  console.log(JSON.stringify({
    request_id: requestId,
    evidence_count: result.evidenceCount,
    retrieval_count: result.retrievalCount,
    has_evidence: result.hasEvidence,
    citations: result.citations,
    context_preview: result.context.slice(0, 1200)
  }, null, 2));

  if (!result.hasEvidence) {
    console.log(
      "No qualifying RAG evidence was found."
    );
  }
}

main()
  .catch(error => {
    console.error("RAG_CONTEXT_TEST_FAILED", {
      name: error.name,
      message: error.message
    });

    process.exitCode = 1;
  })
  .finally(closeMongoDB);
