
"use strict";

const { randomUUID } = require("node:crypto");

const MAX_REASON = 256;

function createAtomicDocumentRecoveryRepository({
  db,
  client,
  enabled = false,
  clock = () => new Date()
} = {}) {
  if (enabled !== true) {
    throw new Error("ATOMIC_RECOVERY_DISABLED");
  }

  if (
    !db || typeof db.collection !== "function" ||
    !client || typeof client.startSession !== "function"
  ) {
    throw new Error("ATOMIC_RECOVERY_DEPENDENCIES_REQUIRED");
  }

  const documents = db.collection("documents");
  const outbox = db.collection("document_processing_outbox");
  const audits = db.collection("document_recovery_audit");

  function validate({ tenantId, documentId, approved, reason }) {
    for (const id of [tenantId, documentId]) {
      if (
        typeof id !== "string" ||
        !id.trim() ||
        id.length > 256
      ) {
        throw new Error("RECOVERY_IDENTITY_INVALID");
      }
    }

    if (approved !== true) {
      throw new Error("RECOVERY_APPROVAL_REQUIRED");
    }

    if (
      typeof reason !== "string" ||
      !reason.trim() ||
      reason.length > MAX_REASON
    ) {
      throw new Error("RECOVERY_REASON_REQUIRED");
    }
  }

  function getNow() {
    const date = clock();

    if (
      !(date instanceof Date) ||
      !Number.isFinite(date.getTime())
    ) {
      throw new Error("RECOVERY_TIME_INVALID");
    }

    return date;
  }

  async function initializeIndexes() {
    await audits.createIndex(
      { tenantId: 1, eventId: 1 },
      {
        unique: true,
        name: "unique_tenant_recovery_event"
      }
    );
  }

  async function transaction(callback) {
    const session = client.startSession();

    try {
      return await session.withTransaction(
        () => callback(session),
        {
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
          readPreference: "primary",
          maxCommitTimeMS: 10000
        }
      );
    } finally {
      await session.endSession();
    }
  }

  async function recoverExpiredDocument({
    tenantId,
    documentId,
    approved = false,
    reason
  } = {}) {
    validate({ tenantId, documentId, approved, reason });

    const eventId = randomUUID();

    return transaction(async session => {
      const now = getNow();

      // Only fenced and expired processing attempts
      // can be recovered. Active and legacy records
      // never match this condition.
      const result = await documents.updateOne(
        {
          tenantId,
          documentId,
          status: "processing",
          processingToken: {
            $type: "string",
            $ne: ""
          },
          processingLeaseUntil: {
            $type: "date",
            $lte: now
          }
        },
        {
          $set: {
            status: "processing_failed",
            embeddingStatus: "failed",
            processingError:
              "RECOVERY_EXPIRED_PROCESSING_LEASE",
            recoveryReviewRequired: true,
            updatedAt: now
          },
          $unset: {
            processingToken: "",
            processingLeaseUntil: ""
          }
        },
        { session }
      );

      if (result.matchedCount !== 1) {
        return {
          status: "not_eligible",
          tenantId,
          documentId
        };
      }

      // If audit insertion fails, MongoDB aborts
      // the entire transaction.
      await audits.insertOne(
        {
          tenantId,
          eventId,
          eventType: "DOCUMENT_PROCESSING_RECOVERED",
          documentId,
          reason,
          approved,
          createdAt: now
        },
        { session }
      );

      return {
        status: "recovered_for_review",
        tenantId,
        documentId,
        eventId
      };
    });
  }

  async function markExhaustedOutbox({
    tenantId,
    documentId,
    outboxId,
    maxAttempts = 5,
    approved = false,
    reason
  } = {}) {
    validate({ tenantId, documentId, approved, reason });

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

    const eventId = randomUUID();

    return transaction(async session => {
      const now = getNow();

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
            { leaseUntil: { $lte: now } }
          ]
        },
        {
          $set: {
            status: "failed",
            failureCode: "PUBLISH_ATTEMPTS_EXHAUSTED",
            reviewRequired: true,
            recoveryReason: reason,
            failedAt: now,
            updatedAt: now
          },
          $unset: {
            leaseToken: "",
            leaseUntil: "",
            leasedAt: ""
          }
        },
        { session }
      );

      if (result.matchedCount !== 1) {
        return {
          status: "not_eligible",
          tenantId,
          documentId,
          outboxId
        };
      }

      await audits.insertOne(
        {
          tenantId,
          eventId,
          eventType: "OUTBOX_ATTEMPTS_EXHAUSTED",
          documentId,
          outboxId,
          attemptsThreshold: maxAttempts,
          reason,
          approved,
          createdAt: now
        },
        { session }
      );

      return {
        status: "failed_requires_review",
        tenantId,
        documentId,
        outboxId,
        eventId
      };
    });
  }

  return {
    initializeIndexes,
    recoverExpiredDocument,
    markExhaustedOutbox
  };
}

module.exports = {
  createAtomicDocumentRecoveryRepository
};

