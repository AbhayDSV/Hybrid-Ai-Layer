
"use strict";

const DEFAULT_STALE_MINUTES = 30;
const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_RESULTS = 100;

function createDocumentProcessingRecoveryRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("RECOVERY_DB_REQUIRED");
  }

  function validateOptions({
    tenantId,
    now,
    staleMinutes,
    maxAttempts,
    limit
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      tenantId.length > 256
    ) {
      throw new Error("RECOVERY_TENANT_REQUIRED");
    }

    if (
      !(now instanceof Date) ||
      !Number.isFinite(now.getTime())
    ) {
      throw new Error("RECOVERY_TIME_INVALID");
    }

    if (
      !Number.isSafeInteger(staleMinutes) ||
      staleMinutes < 15 ||
      staleMinutes > 1440
    ) {
      throw new Error("RECOVERY_STALE_WINDOW_INVALID");
    }

    if (
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 100
    ) {
      throw new Error("RECOVERY_MAX_ATTEMPTS_INVALID");
    }

    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_RESULTS
    ) {
      throw new Error("RECOVERY_LIMIT_INVALID");
    }
  }

  async function scan({
    tenantId,
    now = new Date(),
    staleMinutes = DEFAULT_STALE_MINUTES,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    limit = 20
  } = {}) {
    validateOptions({
      tenantId,
      now,
      staleMinutes,
      maxAttempts,
      limit
    });

    const staleBefore = new Date(
      now.getTime() - staleMinutes * 60 * 1000
    );

    const documents = db.collection("documents");
    const outbox = db.collection(
      "document_processing_outbox"
    );

    // READ ONLY:
    // An old processing timestamp is a signal
    // for investigation, not proof of a crash.
    const staleDocuments = await documents.find(
      {
        tenantId,
        status: "processing",
        processingStartedAt: {
          $lte: staleBefore
        }
      },
      {
        projection: {
          _id: 0,
          tenantId: 1,
          documentId: 1,
          status: 1,
          processingStartedAt: 1,
          updatedAt: 1
        }
      }
    )
      .sort({ processingStartedAt: 1 })
      .limit(limit)
      .toArray();

    // Pending outbox records at their maximum
    // attempt count cannot be claimed again.
    // Exclude records whose lease is still active.
    const exhaustedOutbox = await outbox.find(
      {
        tenantId,
        status: "pending",
        recoveryAuditStatus: "completed",
        attempts: { $gte: maxAttempts },
        $or: [
          { leaseUntil: null },
          { leaseUntil: { $lte: now } }
        ]
      },
      {
        projection: {
          _id: 0,
          tenantId: 1,
          outboxId: 1,
          documentId: 1,
          attempts: 1,
          lastFailureCode: 1,
          nextAttemptAt: 1,
          leaseUntil: 1,
          updatedAt: 1
        }
      }
    )
      .sort({ updatedAt: 1, outboxId: 1 })
      .limit(limit)
      .toArray();

    // Do not automatically reset document states,
    // change attempt counters or publish to SQS.
    return {
      tenantId,
      scannedAt: new Date(now),
      staleBefore,
      staleDocuments,
      exhaustedOutbox,
      requiresReview:
        staleDocuments.length > 0 ||
        exhaustedOutbox.length > 0,
      truncated: {
        staleDocuments:
          staleDocuments.length === limit,
        exhaustedOutbox:
          exhaustedOutbox.length === limit
      }
    };
  }

  return { scan };
}

module.exports = {
  createDocumentProcessingRecoveryRepository
};

