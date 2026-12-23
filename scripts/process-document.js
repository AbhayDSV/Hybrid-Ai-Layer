require("dotenv").config();

const crypto = require("node:crypto");

const { processDocument } =
  require("../src/services/document-processor");

const { closeMongoDB } =
  require("../src/config/mongodb");

async function main() {
  const documentId = process.argv[2];
  const tenantId = process.env.DEV_TENANT_ID;

  if (!documentId || !tenantId) {
    throw new Error(
      "Usage: node scripts/process-document.js DOCUMENT_ID"
    );
  }

  const requestId = crypto.randomUUID();

  console.log("Starting RAG processing", {
    request_id: requestId,
    document_id: documentId
  });

  const result = await processDocument({
    tenantId,
    documentId,
    requestId
  });

  console.log("PROCESSING_SUCCESS", {
    request_id: requestId,
    ...result
  });
}

main()
  .catch(error => {
    console.error("PROCESSING_FAILED", {
      error_type: error.name,
      message: error.message
    });

    process.exitCode = 1;
  })
  .finally(closeMongoDB);
