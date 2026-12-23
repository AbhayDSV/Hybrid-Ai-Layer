
const {
  createIdempotentAuditRepository
} = require("../repositories/idempotent-audit.repository");

function createOutboxAuditCompletionService(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const auditRepository =
    createIdempotentAuditRepository(db);

  async function completeAudit({
    tenantId,
    outbox,
    outboxRepository
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      !outbox ||
      outbox.tenantId !== tenantId ||
      !outbox.outboxId ||
      !outbox.documentId ||
      !outbox.requestId ||
      !outboxRepository ||
      typeof outboxRepository.markRecoveryAuditCompleted !== "function"
    ) {
      throw new Error("INVALID_OUTBOX_AUDIT_CONTEXT");
    }

    if (outbox.recoveryAuditStatus === "completed") {
      return {
        status: "already_completed",
        auditCreated: false
      };
    }

    if (outbox.recoveryAuditStatus !== "pending") {
      throw new Error("OUTBOX_AUDIT_STATE_INVALID");
    }

    // Stable across reconciliation retries.
    const eventId =
      `document-outbox-registration:${outbox.outboxId}`;

    // Always use the original stored requestId,
    // not the requestId of the current recovery run.
    const audit = await auditRepository.insertAuditOnce({
      tenantId,
      eventId,
      requestId: outbox.requestId,
      event: "DOCUMENT_OUTBOX_REGISTRATION_CONFIRMED",
      provider: "document-reconciliation",
      status: "success",
      details: {
        documentId: outbox.documentId,
        outboxId: outbox.outboxId
      }
    });

    // This happens only after the audit insertion
    // succeeds or the identical event is found.
    const marked =
      await outboxRepository.markRecoveryAuditCompleted({
        tenantId,
        outboxId: outbox.outboxId
      });

    if (!marked) {
      // A concurrent worker may have marked the outbox.
      // Without re-reading persistent state, do not
      // assume completion.
      throw new Error(
        "OUTBOX_AUDIT_COMPLETION_NOT_CONFIRMED"
      );
    }

    return {
      status: "completed",
      auditCreated: audit.created,
      eventId
    };
  }

  return {
    completeAudit
  };
}

module.exports = {
  createOutboxAuditCompletionService
};

