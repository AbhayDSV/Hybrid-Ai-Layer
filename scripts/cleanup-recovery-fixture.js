
require("dotenv").config();

const { HeadObjectCommand } =
  require("@aws-sdk/client-s3");

const { s3 } = require("../src/config/s3");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const FIXTURE_ID =
  "64ade163-595f-400d-92b8-76195d0107c7";

const SOURCE_ID =
  "dfba677f-3fa8-483c-911a-7cbb0de96da5";

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;

  if (tenantId !== "tenant-demo-001") {
    throw new Error("UNEXPECTED_TEST_TENANT");
  }

  // Preview only. Never perform deletion in E.1.
  if (process.argv.length !== 2) {
    throw new Error("PREVIEW_ONLY_NO_ARGUMENTS");
  }

  try {
    const db = await connectMongoDB();

    const documents = db.collection("documents");
    const outboxes =
      db.collection("document_processing_outbox");
    const audits = db.collection("ai_audit_logs");

    const fixture = await documents.findOne({
      tenantId,
      documentId: FIXTURE_ID,
      sourceDocumentId: SOURCE_ID,
      recoveryTestFixture: true
    });

    if (!fixture) {
      throw new Error("EXPECTED_FIXTURE_NOT_FOUND");
    }

    const original = await documents.findOne({
      tenantId,
      documentId: SOURCE_ID
    });

    if (!original) {
      throw new Error("ORIGINAL_DOCUMENT_NOT_FOUND");
    }

    if (original.recoveryTestFixture === true) {
      throw new Error("ORIGINAL_MARKED_AS_FIXTURE");
    }

    if (
      fixture.status !== "uploaded" ||
      fixture.embeddingStatus !== "pending" ||
      fixture.s3Bucket !== process.env.S3_BUCKET ||
      fixture.s3Bucket !== original.s3Bucket ||
      fixture.checksumSha256 !==
        original.checksumSha256 ||
      !/^[a-f0-9]{64}$/i.test(
        fixture.checksumSha256 || ""
      )
    ) {
      throw new Error("FIXTURE_METADATA_INVALID");
    }

    const extension =
      fixture.contentType === "application/pdf"
        ? ".pdf"
        : fixture.contentType ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? ".docx"
          : null;

    if (!extension) {
      throw new Error("UNSUPPORTED_FIXTURE_TYPE");
    }

    const expectedFixtureKey =
      `tenants/${tenantId}/documents/${FIXTURE_ID}/original${extension}`;

    const expectedOriginalKey =
      `tenants/${tenantId}/documents/${SOURCE_ID}/original${extension}`;

    if (
      fixture.s3Key !== expectedFixtureKey ||
      original.s3Key !== expectedOriginalKey ||
      fixture.s3Key === original.s3Key
    ) {
      throw new Error("S3_KEY_SAFETY_CHECK_FAILED");
    }

    const [fixtureHead, originalHead] =
      await Promise.all([
        s3.send(new HeadObjectCommand({
          Bucket: fixture.s3Bucket,
          Key: fixture.s3Key,
          ...(fixture.s3VersionId
            ? { VersionId: fixture.s3VersionId }
            : {})
        })),
        s3.send(new HeadObjectCommand({
          Bucket: original.s3Bucket,
          Key: original.s3Key,
          ...(original.s3VersionId
            ? { VersionId: original.s3VersionId }
            : {})
        }))
      ]);

    if (
      fixtureHead.Metadata?.tenantid !== tenantId ||
      fixtureHead.Metadata?.documentid !== FIXTURE_ID ||
      fixtureHead.Metadata?.sha256 !==
        fixture.checksumSha256 ||
      originalHead.Metadata?.tenantid !== tenantId ||
      originalHead.Metadata?.documentid !== SOURCE_ID ||
      originalHead.Metadata?.sha256 !==
        original.checksumSha256 ||
      fixtureHead.ContentLength !== fixture.sizeBytes ||
      originalHead.ContentLength !== original.sizeBytes
    ) {
      throw new Error("S3_METADATA_VERIFICATION_FAILED");
    }

    const outboxRecords = await outboxes.find({
      tenantId,
      documentId: FIXTURE_ID
    }).toArray();

    if (outboxRecords.length !== 1) {
      throw new Error("UNEXPECTED_FIXTURE_OUTBOX_COUNT");
    }

    const outbox = outboxRecords[0];

    if (
      outbox.status !== "pending" ||
      outbox.recoveryAuditStatus !== "completed" ||
      outbox.documentChecksum !==
        fixture.checksumSha256 ||
      !outbox.outboxId
    ) {
      throw new Error("FIXTURE_OUTBOX_STATE_INVALID");
    }

    const auditEventId =
      `document-outbox-registration:${outbox.outboxId}`;

    const matchingAudits = await audits.countDocuments({
      tenantId,
      eventId: auditEventId
    });

    if (matchingAudits !== 1) {
      throw new Error("UNEXPECTED_FIXTURE_AUDIT_COUNT");
    }

    // Also identify other audit events referencing the
    // fixture. We will review them before any deletion.
    const fixtureAuditCount = await audits.countDocuments({
      tenantId,
      "details.documentId": FIXTURE_ID
    });

    console.log(JSON.stringify({
      mode: "preview_only",
      verification: "passed",
      tenantId,
      fixtureDocumentId: FIXTURE_ID,
      originalDocumentId: SOURCE_ID,
      originalDocumentExists: true,
      originalS3ObjectExists: true,
      fixtureS3ObjectExists: true,
      fixtureDocumentCount: 1,
      fixtureOutboxCount: outboxRecords.length,
      fixtureDeterministicAuditCount: matchingAudits,
      fixtureRelatedAuditCount: fixtureAuditCount,
      fixtureS3VersionId:
        fixture.s3VersionId || null,
      deletionPerformed: false
    }, null, 2));

  } finally {
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("RECOVERY_CLEANUP_PREVIEW_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

