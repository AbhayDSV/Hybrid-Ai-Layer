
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
      typeof outbox.outboxId !== "string" ||
      !outbox.outboxId.trim() ||
      !outboxRepository ||
      typeof outboxRepository.getRecoveryAuditState !== "function" ||
      typeof outboxRepository.markRecoveryAuditCompleted !== "function"
    ) {
      throw new Error("INVALID_OUTBOX_AUDIT_CONTEXT");
    }

    // Always load the authoritative state from MongoDB.
    // This also initializes legacy records missing
    // recoveryAuditStatus.
    const current =
      await outboxRepository.getRecoveryAuditState({
        tenantId,
        outboxId: outbox.outboxId
      });

    if (
      !current ||
      current.tenantId !== tenantId ||
      current.outboxId !== outbox.outboxId ||
      current.documentId !== outbox.documentId ||
      typeof current.requestId !== "string" ||
      !current.requestId.trim()
    ) {
      throw new Error("OUTBOX_AUDIT_CONTEXT_MISMATCH");
    }

    if (current.recoveryAuditStatus === "completed") {
      return {
        status: "already_completed",
        auditCreated: false
      };
    }

    if (current.recoveryAuditStatus !== "pending") {
      throw new Error("OUTBOX_AUDIT_STATE_INVALID");
    }

    // Deterministic ID remains stable across retries.
    const eventId =
      `document-outbox-registration:${current.outboxId}`;

    // The original persisted requestId is required.
    // Never use the current reconciliation run's requestId.
    const audit = await auditRepository.insertAuditOnce({
      tenantId,
      eventId,
      requestId: current.requestId,
      event: "DOCUMENT_OUTBOX_REGISTRATION_CONFIRMED",
      provider: "document-reconciliation",
      status: "success",
      details: {
        documentId: current.documentId,
        outboxId: current.outboxId
      }
    });

    // Audit must exist before marking completion.
    const marked =
      await outboxRepository.markRecoveryAuditCompleted({
        tenantId,
        outboxId: current.outboxId
      });

    if (marked) {
      return {
        status: "completed",
        auditCreated: audit.created,
        eventId
      };
    }

    // Another worker might have completed the same audit.
    // Check persisted state before reporting a failure.
    const latest =
      await outboxRepository.getRecoveryAuditState({
        tenantId,
        outboxId: current.outboxId
      });

    if (
      latest &&
      latest.tenantId === tenantId &&
      latest.outboxId === current.outboxId &&
      latest.documentId === current.documentId &&
      latest.requestId === current.requestId &&
      latest.recoveryAuditStatus === "completed"
    ) {
      return {
        status: "already_completed",
        auditCreated: audit.created,
        eventId
      };
    }

    // Do not claim completion unless MongoDB confirms it.
    throw new Error(
      "OUTBOX_AUDIT_COMPLETION_NOT_CONFIRMED"
    );
  }

  return {
    completeAudit
  };
}

module.exports = {
  createOutboxAuditCompletionService
};
