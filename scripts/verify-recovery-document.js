
require("dotenv").config();

const {
  HeadObjectCommand,
  S3Client
} = require("@aws-sdk/client-s3");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;
  const documentId = process.argv[2];

  if (!tenantId || !documentId) {
    throw new Error(
      "Usage: node scripts/verify-recovery-document.js DOCUMENT_ID"
    );
  }

  if (!/^[a-f0-9-]{36}$/i.test(documentId)) {
    throw new Error("INVALID_DOCUMENT_ID");
  }

  const db = await connectMongoDB();

  try {
    const document = await db.collection("documents").findOne({
      tenantId,
      documentId
    });

    if (!document) {
      throw new Error("DOCUMENT_NOT_FOUND_FOR_TENANT");
    }

    if (
      document.status !== "uploaded" ||
      document.embeddingStatus !== "pending"
    ) {
      throw new Error("DOCUMENT_NOT_ELIGIBLE");
    }

    const expectedPrefix =
      `tenants/${tenantId}/documents/${documentId}/`;

    if (
      document.s3Bucket !== process.env.S3_BUCKET ||
      typeof document.s3Key !== "string" ||
      !document.s3Key.startsWith(expectedPrefix) ||
      typeof document.checksumSha256 !== "string" ||
      !/^[a-f0-9]{64}$/i.test(document.checksumSha256)
    ) {
      throw new Error("DOCUMENT_STORAGE_METADATA_INVALID");
    }

    const s3 = new S3Client({
      region: process.env.S3_REGION || "ap-south-1"
    });

    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: document.s3Bucket,
        Key: document.s3Key,
        ...(document.s3VersionId
          ? { VersionId: document.s3VersionId }
          : {})
      })
    );

    if (
      head.Metadata?.documentid !== documentId ||
      head.Metadata?.tenantid !== tenantId ||
      head.Metadata?.sha256?.toLowerCase() !==
        document.checksumSha256.toLowerCase()
    ) {
      throw new Error("S3_OBJECT_METADATA_MISMATCH");
    }

    const outboxCount = await db
      .collection("document_processing_outbox")
      .countDocuments({
        tenantId,
        documentId,
        documentChecksum:
          document.checksumSha256.toLowerCase()
      });

    console.log(JSON.stringify({
      verification: "passed",
      tenantId,
      documentId,
      s3ObjectExists: true,
      s3MetadataMatches: true,
      outboxCount,
      eligibleForRecovery: true
    }, null, 2));

  } finally {
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("RECOVERY_DOCUMENT_VERIFICATION_FAILED", {
    errorType: error.name,
    errorMessage: error.message
  });

  process.exitCode = 1;
});
