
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

const {
  createOutboxAuditCompletionService
} = require("./outbox-audit-completion.service");

// --------------------------------------------------
// 1. Default dependencies
// --------------------------------------------------

async function createDefaultDependencies() {
  const db = await connectMongoDB();

  const outboxRepository =
    createProcessingOutboxRepository(db);

  const auditCompletionService =
    createOutboxAuditCompletionService(db);

  return {
    scanner: createDocumentRecoveryRepository(db),

    outbox: outboxRepository,

    getDocument,

    // Keep the existing durable failure-audit writer.
    saveAuditEvent,

    // Retry-safe, idempotent success-audit completion.
    async completeAudit({ tenantId, outbox }) {
      return auditCompletionService.completeAudit({
        tenantId,
        outbox,
        outboxRepository
      });
    }
  };
}

// --------------------------------------------------
// 2. Validate current document eligibility
// --------------------------------------------------

function isStillEligible(document, candidate, tenantId) {
  if (
    !document ||
    document.tenantId !== tenantId ||
    candidate.tenantId !== tenantId
  ) {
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

// --------------------------------------------------
// 3. Reconcile uploaded documents
// --------------------------------------------------

async function reconcileDocumentOutbox({
  tenantId,
  requestId = crypto.randomUUID(),
  limit = 25,
  afterId = null,
  dependencies = null
}) {
  if (
    typeof tenantId !== "string" ||
    !tenantId.trim()
  ) {
    throw new Error("TENANT_ID_REQUIRED");
  }

  if (
    typeof requestId !== "string" ||
    !requestId.trim()
  ) {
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

  const scan =
    await deps.scanner.findRecoveryCandidates({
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
      // Never trust a stale scanner result.
      // Re-read the document within the requested tenant.
      const document = await deps.getDocument(
        tenantId,
        candidate.documentId
      );

      if (!isStillEligible(document, candidate, tenantId)) {
        summary.skipped++;
        continue;
      }

      // Atomic upsert prevents duplicate processing requests.
      // Existing outbox status and original request ID
      // are preserved by the repository.
      const outbox =
        await deps.outbox.createPendingProcessingRequest({
          tenantId,
          documentId: document.documentId,
          documentChecksum: document.checksumSha256,
          requestId
        });

      // Complete the audit for new AND existing outboxes.
      //
      // If an earlier run inserted the audit but failed
      // before marking its completion, this retries the
      // same deterministic audit event safely.
      await deps.completeAudit({
        tenantId,
        outbox
      });

      // Count recovery only after audit completion
      // has been confirmed.
      if (outbox.created) {
        summary.recovered++;
      } else {
        summary.existing++;
      }

    } catch (error) {
      summary.failed++;

      console.error(
        "DOCUMENT_OUTBOX_RECONCILIATION_FAILED",
        {
          tenant_id: tenantId,
          document_id: candidate.documentId,
          request_id: requestId,
          error_type: error.name
        }
      );

      // Preserve existing tenant-scoped failure audits.
      // An audit-write failure must not delete or reset
      // an already-created outbox record.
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
        console.error(
          "RECOVERY_AUDIT_WRITE_FAILED",
          {
            tenant_id: tenantId,
            document_id: candidate.documentId,
            request_id: requestId,
            error_type: auditError.name
          }
        );
      }
    }
  }

  return summary;
}

module.exports = {
  reconcileDocumentOutbox,
  isStillEligible
};
