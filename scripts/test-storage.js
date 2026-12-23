require("dotenv").config();

const crypto = require("node:crypto");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const { verifyS3 } = require("../src/config/s3");

const {
  initializeDocumentIndexes,
  createDocumentMetadata,
  getDocument
} = require("../src/repositories/document.repository");

const {
  saveAuditEvent
} = require("../src/repositories/audit.repository");

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;

  if (!tenantId || !process.env.S3_BUCKET) {
    throw new Error("Missing development storage configuration");
  }

  await connectMongoDB();
  await initializeDocumentIndexes();

  console.log("MongoDB indexes ready");

  await verifyS3();

  // Test metadata only; no actual file is uploaded.
  const metadata = await createDocumentMetadata({
    tenantId,
    originalName: "sample-policy.pdf",
    contentType: "application/pdf",
    sizeBytes: 1024,
    uploadedBy: "local-development-test"
  });

  console.log("Document metadata created:", metadata);

  const document = await getDocument(
    tenantId,
    metadata.documentId
  );

  if (!document) {
    throw new Error("Document lookup failed");
  }

  // Verify tenant-scoped lookup.
  const unauthorizedLookup = await getDocument(
    "different-test-tenant",
    metadata.documentId
  );

  if (unauthorizedLookup !== null) {
    throw new Error("Tenant isolation test failed");
  }

  console.log("Tenant-scoped lookup verified");

  const requestId = crypto.randomUUID();

  await saveAuditEvent({
    tenantId,
    requestId,
    event: "DOCUMENT_METADATA_CREATED",
    provider: "rag",
    status: "success",
    details: {
      documentId: metadata.documentId
    }
  });

  console.log("MongoDB audit event saved");
  console.log("PHASE 3 STEP 3.1: SUCCESS");
}

main()
  .catch(error => {
    console.error("Storage test failed:", {
      name: error.name,
      message: error.message
    });
    process.exitCode = 1;
  })
  .finally(closeMongoDB);
