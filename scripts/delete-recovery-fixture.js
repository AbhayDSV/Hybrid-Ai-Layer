
require("dotenv").config();

const {
  S3Client,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  DeleteObjectCommand
} = require("@aws-sdk/client-s3");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const TENANT_ID = "tenant-demo-001";

const FIXTURE_ID =
  "64ade163-595f-400d-92b8-76195d0107c7";

const SOURCE_ID =
  "dfba677f-3fa8-483c-911a-7cbb0de96da5";

async function listExactVersions(s3, bucket, key) {
  const versions = [];
  let keyMarker;
  let versionIdMarker;

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: key,
        ...(keyMarker
          ? { KeyMarker: keyMarker }
          : {}),
        ...(versionIdMarker
          ? { VersionIdMarker: versionIdMarker }
          : {})
      })
    );

    const entries = [
      ...(page.Versions || []),
      ...(page.DeleteMarkers || [])
    ];

    // Reject unexpected keys under the fixture prefix.
    if (entries.some(item => item.Key !== key)) {
      throw new Error("UNEXPECTED_S3_KEY");
    }

    versions.push(...entries);

    if (!page.IsTruncated) break;

    if (
      !page.NextKeyMarker ||
      (
        page.NextKeyMarker === keyMarker &&
        page.NextVersionIdMarker === versionIdMarker
      )
    ) {
      throw new Error("INVALID_S3_PAGINATION");
    }

    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  } while (true);

  return versions;
}

async function main() {
  const apply = process.argv.includes("--apply");

  if (
    process.argv.length > 3 ||
    (process.argv.length === 3 && !apply)
  ) {
    throw new Error(
      "Usage: node scripts/delete-recovery-fixture.js [--apply]"
    );
  }

  if (process.env.DEV_TENANT_ID !== TENANT_ID) {
    throw new Error("UNEXPECTED_TEST_TENANT");
  }

  const s3 = new S3Client({
    region: process.env.S3_REGION || "ap-south-1"
  });

  try {
    const db = await connectMongoDB();

    const documents = db.collection("documents");
    const outboxes =
      db.collection("document_processing_outbox");

    const fixtureFilter = {
      tenantId: TENANT_ID,
      documentId: FIXTURE_ID,
      sourceDocumentId: SOURCE_ID,
      recoveryTestFixture: true,
      status: "uploaded",
      embeddingStatus: "pending"
    };

    const fixture = await documents.findOne(fixtureFilter);

    const original = await documents.findOne({
      tenantId: TENANT_ID,
      documentId: SOURCE_ID,
      recoveryTestFixture: { $ne: true }
    });

    if (!fixture || !original) {
      throw new Error("FIXTURE_OR_ORIGINAL_NOT_FOUND");
    }

    const extension =
      fixture.contentType === "application/pdf"
        ? ".pdf"
        : fixture.contentType ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? ".docx"
          : null;

    if (!extension) {
      throw new Error("INVALID_FIXTURE_TYPE");
    }

    const fixtureKey =
      `tenants/${TENANT_ID}/documents/${FIXTURE_ID}/original${extension}`;

    const originalPrefix =
      `tenants/${TENANT_ID}/documents/${SOURCE_ID}/`;

    if (
      !process.env.S3_BUCKET ||
      fixture.s3Bucket !== process.env.S3_BUCKET ||
      original.s3Bucket !== process.env.S3_BUCKET ||
      fixture.s3Key !== fixtureKey ||
      !original.s3Key?.startsWith(originalPrefix) ||
      original.s3Key === fixtureKey ||
      fixture.checksumSha256 !== original.checksumSha256
    ) {
      throw new Error("FIXTURE_STORAGE_SAFETY_CHECK_FAILED");
    }

    const outboxRecords = await outboxes.find({
      tenantId: TENANT_ID,
      documentId: FIXTURE_ID
    }).toArray();

    if (outboxRecords.length !== 1) {
      throw new Error("UNEXPECTED_OUTBOX_COUNT");
    }

    const outbox = outboxRecords[0];

    if (
      outbox.status !== "pending" ||
      outbox.attempts !== 0 ||
      outbox.leaseUntil != null ||
      outbox.recoveryAuditStatus !== "completed" ||
      outbox.documentChecksum !== fixture.checksumSha256
    ) {
      throw new Error("OUTBOX_NOT_SAFE_TO_DELETE");
    }

    const chunkCount = await db
      .collection("document_chunks")
      .countDocuments({
        tenantId: TENANT_ID,
        documentId: FIXTURE_ID
      });

    if (chunkCount !== 0) {
      throw new Error("FIXTURE_HAS_DOCUMENT_CHUNKS");
    }

    // Confirm that the protected original still exists.
    await s3.send(new HeadObjectCommand({
      Bucket: original.s3Bucket,
      Key: original.s3Key,
      ...(original.s3VersionId
        ? { VersionId: original.s3VersionId }
        : {})
    }));

    const versions = await listExactVersions(
      s3,
      fixture.s3Bucket,
      fixtureKey
    );

    if (versions.length === 0) {
      throw new Error("FIXTURE_S3_OBJECT_NOT_FOUND");
    }

    const preview = {
      mode: apply ? "apply" : "preview",
      tenantId: TENANT_ID,
      fixtureDocumentId: FIXTURE_ID,
      originalDocumentId: SOURCE_ID,
      fixtureVersionCount: versions.length,
      fixtureOutboxCount: 1,
      fixtureChunkCount: 0,
      auditHistoryPreserved: true
    };

    if (!apply) {
      console.log(JSON.stringify({
        ...preview,
        deletionPerformed: false
      }, null, 2));
      return;
    }

    // Delete only the exact fixture key and its versions.
    // A version ID of "null" is a valid S3 version ID.
    for (const version of versions) {
      await s3.send(new DeleteObjectCommand({
        Bucket: fixture.s3Bucket,
        Key: fixtureKey,
        ...(version.VersionId != null
          ? { VersionId: version.VersionId }
          : {})
      }));
    }

    // Verify that no fixture versions or markers remain.
    const remainingVersions = await listExactVersions(
      s3,
      fixture.s3Bucket,
      fixtureKey
    );

    if (remainingVersions.length !== 0) {
      throw new Error("FIXTURE_S3_DELETION_INCOMPLETE");
    }

    // Remove the specific outbox record.
    const outboxResult = await outboxes.deleteOne({
      _id: outbox._id,
      tenantId: TENANT_ID,
      documentId: FIXTURE_ID,
      outboxId: outbox.outboxId,
      status: "pending",
      attempts: 0,
      leaseUntil: null
    });

    if (outboxResult.deletedCount !== 1) {
      throw new Error("FIXTURE_OUTBOX_DELETION_FAILED");
    }

    // Delete only the explicitly marked test document.
    const documentResult =
      await documents.deleteOne(fixtureFilter);

    if (documentResult.deletedCount !== 1) {
      throw new Error("FIXTURE_DOCUMENT_DELETION_FAILED");
    }

    // Verify that the original remains protected.
    const originalAfter = await documents.findOne({
      tenantId: TENANT_ID,
      documentId: SOURCE_ID
    });

    if (
      !originalAfter ||
      originalAfter.s3Key !== original.s3Key
    ) {
      throw new Error("ORIGINAL_DOCUMENT_VERIFICATION_FAILED");
    }

    await s3.send(new HeadObjectCommand({
      Bucket: original.s3Bucket,
      Key: original.s3Key,
      ...(original.s3VersionId
        ? { VersionId: original.s3VersionId }
        : {})
    }));

    console.log(JSON.stringify({
      result: "FIXTURE_CLEANUP_COMPLETED",
      fixtureDocumentDeleted: true,
      fixtureOutboxDeleted: true,
      fixtureS3VersionsDeleted: versions.length,
      originalDocumentPreserved: true,
      originalS3ObjectPreserved: true,
      auditHistoryPreserved: true
    }, null, 2));

  } finally {
    s3.destroy();
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("FIXTURE_CLEANUP_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

