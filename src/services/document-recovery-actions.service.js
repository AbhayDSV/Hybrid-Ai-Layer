
"use strict";

const MAX_REASON_LENGTH = 256;

function createDocumentRecoveryActions({
  db,
  leaseRepository,
  clock = () => new Date(),
  enabled = false
} = {}) {
  if (enabled !== true) {
    throw new Error("RECOVERY_ACTIONS_DISABLED");
  }

  if (
    !db ||
    typeof db.collection !== "function" ||
    !leaseRepository ||
    typeof leaseRepository.reclaimExpired !== "function" ||
    typeof leaseRepository.finalize !== "function"
  ) {
    throw new Error("RECOVERY_DEPENDENCIES_INVALID");
  }

  const outbox = db.collection(
    "document_processing_outbox"
  );

  if (!outbox || typeof outbox.updateOne !== "function") {
    throw new Error("RECOVERY_OUTBOX_COLLECTION_INVALID");
  }

  function validateRequest({
    tenantId,
    documentId,
    approved,
    reason
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      tenantId.length > 256 ||
      typeof documentId !== "string" ||
      !documentId.trim() ||
      documentId.length > 256
    ) {
      throw new Error("RECOVERY_IDENTITY_INVALID");
    }

    if (approved !== true) {
      throw new Error("RECOVERY_APPROVAL_REQUIRED");
    }

    if (
      typeof reason !== "string" ||
      !reason.trim() ||
      reason.length > MAX_REASON_LENGTH
    ) {
      throw new Error("RECOVERY_REASON_REQUIRED");
    }
  }

  function now() {
    const value = clock();

    if (
      !(value instanceof Date) ||
      !Number.isFinite(value.getTime())
    ) {
      throw new Error("RECOVERY_CLOCK_INVALID");
    }

    return value;
  }

  /**
   * Manually recover an expired, token-fenced
   * processing attempt.
   *
   * This does NOT process the document again.
   * It transitions it to processing_failed,
   * allowing an explicitly controlled future retry.
   */
  async function recoverExpiredDocument({
    tenantId,
    documentId,
    approved = false,
    reason
  } = {}) {
    validateRequest({
      tenantId,
      documentId,
      approved,
      reason
    });

    const claimed = await leaseRepository.reclaimExpired({
      tenantId,
      documentId,
      now: now(),
      leaseSeconds: 600
    });

    if (!claimed) {
      return {
        status: "not_eligible",
        tenantId,
        documentId
      };
    }

    if (
      claimed.tenantId !== tenantId ||
      claimed.documentId !== documentId ||
      typeof claimed.token !== "string" ||
      !claimed.token
    ) {
      throw new Error("RECOVERY_CLAIM_INVALID");
    }

    // If ownership was replaced or expired again,
    // finalize() rejects this conditional update.
    //
    // Propagate errors rather than reporting success.
    await leaseRepository.finalize({
      tenantId,
      documentId,
      token: claimed.token,
      now: now(),
      outcome: "processing_failed",
      reason: "RECOVERY_EXPIRED_PROCESSING_LEASE"
    });

    return {
      status: "recovered_for_review",
      tenantId,
      documentId,
      reason
    };
  }

  /**
   * Mark an exhausted publishing request as failed.
   *
   * This does not reset attempts, create an outbox
   * message, or perform an SQS operation.
   */
  async function markExhaustedOutbox({
    tenantId,
    documentId,
    outboxId,
    maxAttempts = 5,
    approved = false,
    reason
  } = {}) {
    validateRequest({
      tenantId,
      documentId,
      approved,
      reason
    });

    if (
      typeof outboxId !== "string" ||
      !outboxId.trim() ||
      outboxId.length > 256
    ) {
      throw new Error("RECOVERY_OUTBOX_ID_INVALID");
    }

    if (
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 100
    ) {
      throw new Error("RECOVERY_MAX_ATTEMPTS_INVALID");
    }

    const timestamp = now();

    const result = await outbox.updateOne(
      {
        tenantId,
        documentId,
        outboxId,
        status: "pending",
        recoveryAuditStatus: "completed",
        attempts: { $gte: maxAttempts },
        $or: [
          { leaseUntil: null },
          { leaseUntil: { $lte: timestamp } }
        ]
      },
      {
        $set: {
          status: "failed",
          failureCode: "PUBLISH_ATTEMPTS_EXHAUSTED",
          reviewRequired: true,
          recoveryReason: reason,
          failedAt: timestamp,
          updatedAt: timestamp
        },
        $unset: {
          leaseToken: "",
          leaseUntil: "",
          leasedAt: ""
        }
      },
      {
        writeConcern: { w: "majority" }
      }
    );

    if (result.matchedCount !== 1) {
      return {
        status: "not_eligible",
        tenantId,
        documentId,
        outboxId
      };
    }

    return {
      status: "failed_requires_review",
      tenantId,
      documentId,
      outboxId
    };
  }

  return {
    recoverExpiredDocument,
    markExhaustedOutbox
  };
}

module.exports = {
  createDocumentRecoveryActions
};

