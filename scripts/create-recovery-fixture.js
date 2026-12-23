
require("dotenv").config();

const crypto = require("node:crypto");

const {
  CopyObjectCommand,
  HeadObjectCommand,
  S3Client
} = require("@aws-sdk/client-s3");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const TEST_PREFIX = "recovery-fixture-";

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;
  const sourceDocumentId = process.argv[2];

  if (
    !tenantId ||
    !/^[a-f0-9-]{36}$/i.test(sourceDocumentId || "")
  ) {
    throw new Error(
      "Usage: node scripts/create-recovery-fixture.js SOURCE_DOCUMENT_UUID"
    );
  }

  const db = await connectMongoDB();

  const s3 = new S3Client({
    region: process.env.S3_REGION || "ap-south-1"
  });

  try {
    const source = await db.collection("documents").findOne({
      tenantId,
      documentId: sourceDocumentId,
      status: "uploaded",
      embeddingStatus: "pending"
    });

    if (!source) {
      throw new Error("SOURCE_DOCUMENT_NOT_ELIGIBLE");
    }

    const expectedSourcePrefix =
      `tenants/${tenantId}/documents/${sourceDocumentId}/`;

    if (
      !process.env.S3_BUCKET ||
      source.s3Bucket !== process.env.S3_BUCKET ||
      typeof source.s3Key !== "string" ||
      !source.s3Key.startsWith(expectedSourcePrefix) ||
      !/^[a-f0-9]{64}$/i.test(source.checksumSha256 || "")
    ) {
      throw new Error("SOURCE_METADATA_INVALID");
    }

    const sourceHead = await s3.send(
      new HeadObjectCommand({
        Bucket: source.s3Bucket,
        Key: source.s3Key,
        ...(source.s3VersionId
          ? { VersionId: source.s3VersionId }
          : {})
      })
    );

    if (
      sourceHead.Metadata?.tenantid !== tenantId ||
      sourceHead.Metadata?.documentid !== sourceDocumentId ||
      sourceHead.Metadata?.sha256?.toLowerCase() !==
        source.checksumSha256.toLowerCase()
    ) {
      throw new Error("SOURCE_S3_METADATA_MISMATCH");
    }

    const documentId = crypto.randomUUID();

    const extension =
      source.contentType === "application/pdf"
        ? ".pdf"
        : source.contentType ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? ".docx"
          : null;

    if (!extension) {
      throw new Error("UNSUPPORTED_TEST_DOCUMENT_TYPE");
    }

    const destinationKey =
      `tenants/${tenantId}/documents/${documentId}/original${extension}`;

    const copySource =
      `${encodeURIComponent(source.s3Bucket)}/` +
      source.s3Key.split("/").map(encodeURIComponent).join("/") +
      (source.s3VersionId
        ? `?versionId=${encodeURIComponent(source.s3VersionId)}`
        : "");

    const copyResult = await s3.send(
      new CopyObjectCommand({
        Bucket: source.s3Bucket,
        Key: destinationKey,
        CopySource: copySource,
        MetadataDirective: "REPLACE",
        ContentType: source.contentType,
        Metadata: {
          tenantid: tenantId,
          documentid: documentId,
          sha256: source.checksumSha256.toLowerCase()
        }
      })
    );

    const destinationHead = await s3.send(
      new HeadObjectCommand({
        Bucket: source.s3Bucket,
        Key: destinationKey,
        ...(copyResult.VersionId
          ? { VersionId: copyResult.VersionId }
          : {})
      })
    );

    if (
      destinationHead.Metadata?.tenantid !== tenantId ||
      destinationHead.Metadata?.documentid !== documentId ||
      destinationHead.Metadata?.sha256?.toLowerCase() !==
        source.checksumSha256.toLowerCase() ||
      destinationHead.ContentLength !== source.sizeBytes
    ) {
      throw new Error("COPIED_S3_OBJECT_VERIFICATION_FAILED");
    }

    // An isolated test record. It is deliberately
    // not registered in the processing outbox.
    const fixture = {
      documentId,
      tenantId,
      originalName: `${TEST_PREFIX}${source.originalName}`,
      contentType: source.contentType,
      sizeBytes: source.sizeBytes,
      uploadedBy: "recovery-fixture-cli",
      checksumSha256: source.checksumSha256.toLowerCase(),
      s3Bucket: source.s3Bucket,
      s3Key: destinationKey,
      s3VersionId: copyResult.VersionId || null,
      status: "uploaded",
      embeddingStatus: "pending",
      recoveryTestFixture: true,
      sourceDocumentId,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection("documents").insertOne(fixture);

    const outboxCount = await db
      .collection("document_processing_outbox")
      .countDocuments({
        tenantId,
        documentId
      });

    if (outboxCount !== 0) {
      throw new Error("TEST_FIXTURE_OUTBOX_UNEXPECTED");
    }

    console.log(JSON.stringify({
      result: "RECOVERY_FIXTURE_CREATED",
      tenantId,
      documentId,
      sourceDocumentId,
      s3ObjectVerified: true,
      status: fixture.status,
      embeddingStatus: fixture.embeddingStatus,
      recoveryTestFixture: true,
      matchingOutboxCount: outboxCount
    }, null, 2));

  } finally {
    s3.destroy();
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("RECOVERY_FIXTURE_CREATION_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

