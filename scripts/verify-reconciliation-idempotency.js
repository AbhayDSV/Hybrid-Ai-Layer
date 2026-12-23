
require("dotenv").config();

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;
  const documentId = process.argv[2];

  if (
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof documentId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(documentId)
  ) {
    throw new Error(
      "Usage: node scripts/verify-reconciliation-idempotency.js FIXTURE_DOCUMENT_UUID"
    );
  }

  try {
    const db = await connectMongoDB();

    // Fetch only this tenant's isolated test fixture.
    const document = await db.collection("documents").findOne({
      tenantId,
      documentId,
      recoveryTestFixture: true
    });

    if (!document) {
      throw new Error("RECOVERY_FIXTURE_NOT_FOUND");
    }

    if (
      document.status !== "uploaded" ||
      document.embeddingStatus !== "pending" ||
      typeof document.checksumSha256 !== "string" ||
      !/^[a-f0-9]{64}$/i.test(document.checksumSha256)
    ) {
      throw new Error("RECOVERY_FIXTURE_STATE_INVALID");
    }

    const outboxRecords = await db
      .collection("document_processing_outbox")
      .find({
        tenantId,
        documentId
      })
      .toArray();

    if (outboxRecords.length !== 1) {
      throw new Error("OUTBOX_COUNT_INVALID");
    }

    const outbox = outboxRecords[0];

    if (
      outbox.documentChecksum !==
        document.checksumSha256.toLowerCase() ||
      outbox.recoveryAuditStatus !== "completed" ||
      !(outbox.recoveryAuditCompletedAt instanceof Date)
    ) {
      throw new Error("OUTBOX_STATE_INVALID");
    }

    const eventId =
      `document-outbox-registration:${outbox.outboxId}`;

    const audits = await db
      .collection("ai_audit_logs")
      .find({
        tenantId,
        eventId
      })
      .toArray();

    if (audits.length !== 1) {
      throw new Error("AUDIT_COUNT_INVALID");
    }

    const audit = audits[0];

    if (
      audit.event !==
        "DOCUMENT_OUTBOX_REGISTRATION_CONFIRMED" ||
      audit.status !== "success" ||
      audit.requestId !== outbox.requestId ||
      audit.details?.documentId !== documentId ||
      audit.details?.outboxId !== outbox.outboxId
    ) {
      throw new Error("AUDIT_CONTENT_INVALID");
    }

    console.log(JSON.stringify({
      verification: "passed",
      tenantId,
      documentId,
      outboxId: outbox.outboxId,
      outboxCount: outboxRecords.length,
      auditCount: audits.length,
      outboxStatus: outbox.status,
      recoveryAuditStatus: outbox.recoveryAuditStatus,
      outboxCreatedAt: outbox.createdAt,
      auditTimestamp: audit.timestamp
    }, null, 2));

  } finally {
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("IDEMPOTENCY_VERIFICATION_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

