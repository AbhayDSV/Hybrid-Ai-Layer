
const crypto = require("node:crypto");

const {
  connectMongoDB
} = require("../config/mongodb");

const {
  getDocument
} = require("../repositories/document.repository");

const {
  createDocumentRecoveryRepository
} = require("../repositories/document-recovery.repository");

const {
  createProcessingOutboxRepository
} = require("../repositories/processing-outbox.repository");

const {
  saveAuditEvent
} = require("../repositories/audit.repository");

// Dependencies can be replaced by unit-test mocks.
async function createDefaultDependencies() {
  const db = await connectMongoDB();

  return {
    scanner: createDocumentRecoveryRepository(db),
    outbox: createProcessingOutboxRepository(db),
    getDocument,
    saveAuditEvent
  };
}

function isStillEligible(document, candidate, tenantId) {
  if (!document || document.tenantId !== tenantId) {
    return false;
  }

  if (document.documentId !== candidate.documentId) {
    return false;
  }

  if (
    document.status !== "uploaded" ||
    document.embeddingStatus !== "pending"
  ) {
    return false;
  }

  if (
    typeof document.checksumSha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(document.checksumSha256) ||
    document.checksumSha256.toLowerCase() !==
      candidate.documentChecksum.toLowerCase()
  ) {
    return false;
  }

  const expectedPrefix =
    `tenants/${tenantId}/documents/${document.documentId}/`;

  return (
    !!process.env.S3_BUCKET &&
    document.s3Bucket === process.env.S3_BUCKET &&
    typeof document.s3Key === "string" &&
    document.s3Key.startsWith(expectedPrefix)
  );
}

async function reconcileDocumentOutbox({
  tenantId,
  requestId = crypto.randomUUID(),
  limit = 25,
  afterId = null,
  dependencies = null
}) {
  if (typeof tenantId !== "string" || !tenantId.trim()) {
    throw new Error("TENANT_ID_REQUIRED");
  }

  if (typeof requestId !== "string" || !requestId.trim()) {
    throw new Error("REQUEST_ID_REQUIRED");
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  ) {
    throw new Error("INVALID_RECOVERY_LIMIT");
  }

  const deps =
    dependencies || await createDefaultDependencies();

  const scan = await deps.scanner.findRecoveryCandidates({
    tenantId,
    limit,
    afterId
  });

  const summary = {
    tenantId,
    requestId,
    scanned: scan.candidates.length,
    recovered: 0,
    existing: 0,
    skipped: 0,
    failed: 0,
    nextCursor: scan.nextCursor
  };

  for (const candidate of scan.candidates) {
    try {
      // Re-read metadata to defend against stale scanner results.
      const document = await deps.getDocument(
        tenantId,
        candidate.documentId
      );

      if (!isStillEligible(document, candidate, tenantId)) {
        summary.skipped++;
        continue;
      }

      // The existing repository uses an atomic upsert
      // and a unique (tenantId, documentId, checksum) index.
      const outbox =
        await deps.outbox.createPendingProcessingRequest({
          tenantId,
          documentId: document.documentId,
          documentChecksum: document.checksumSha256,
          requestId
        });

      // Audit both new and previously registered requests.
      // In particular, this makes an interrupted audit
      // recoverable on a later reconciliation pass.
      // await deps.saveAuditEvent({
      //   tenantId,
      //   requestId,
      //   event: outbox.created
      //     ? "DOCUMENT_OUTBOX_RECOVERED"
      //     : "DOCUMENT_OUTBOX_RECONCILIATION_EXISTING",
      //   provider: "document-reconciliation",
      //   status: "success",
      //   details: {
      //     documentId: document.documentId,
      //     outboxId: outbox.outboxId,
      //     outboxStatus: outbox.status,
      //     newlyCreated: outbox.created
      //   }
      // });

      // if (outbox.created) {
      //   summary.recovered++;
      // } else {
      //   summary.existing++;
      // }


if (outbox.created) {
  // Write a recovery audit only when a new
  // processing outbox record was created.
  await deps.saveAuditEvent({
    tenantId,
    requestId,
    event: "DOCUMENT_OUTBOX_RECOVERED",
    provider: "document-reconciliation",
    status: "success",
    details: {
      documentId: document.documentId,
      outboxId: outbox.outboxId,
      outboxStatus: outbox.status,
      newlyCreated: true
    }
  });

  summary.recovered++;
} else {
  // Existing request: do not reset its state
  // or create another routine audit event.
  summary.existing++;
}


    } catch (error) {
      summary.failed++;

      console.error("DOCUMENT_OUTBOX_RECONCILIATION_FAILED", {
        tenant_id: tenantId,
        document_id: candidate.documentId,
        request_id: requestId,
        error_type: error.name
      });

      // Attempt a persistent failure audit. Do not overwrite
      // the original failure if auditing is also unavailable.
      try {
        await deps.saveAuditEvent({
          tenantId,
          requestId,
          event: "DOCUMENT_OUTBOX_RECONCILIATION_FAILED",
          provider: "document-reconciliation",
          status: "failed",
          details: {
            documentId: candidate.documentId,
            reason: error.name
          }
        });
      } catch (auditError) {
        console.error("RECOVERY_AUDIT_WRITE_FAILED", {
          tenant_id: tenantId,
          document_id: candidate.documentId,
          request_id: requestId,
          error_type: auditError.name
        });
      }
    }
  }

  return summary;
}

module.exports = {
  reconcileDocumentOutbox,
  isStillEligible
};

