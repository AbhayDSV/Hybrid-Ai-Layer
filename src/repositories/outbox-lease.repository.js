
const crypto = require("node:crypto");

const COLLECTION_NAME =
  "document_processing_outbox";

function createOutboxLeaseRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_CONNECTION_REQUIRED");
  }

  const collection = db.collection(COLLECTION_NAME);

  /**
   * Atomically claim one eligible outbox record.
   *
   * Safety guarantees:
   * - Tenant-scoped MongoDB query.
   * - Only pending, audit-completed records.
   * - No unexpired lease may be claimed.
   * - Retry time must have arrived.
   * - Maximum attempts enforced.
   * - Each claim gets a unique lease token.
   *
   * A lease token must be checked when later
   * marking a record dispatched or retryable.
   */
  async function claimOne({
    tenantId,
    leaseSeconds = 120,
    maxAttempts = 5,
    now = new Date()
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim()
    ) {
      throw new Error("TENANT_ID_REQUIRED");
    }

    if (
      !Number.isSafeInteger(leaseSeconds) ||
      leaseSeconds < 30 ||
      leaseSeconds > 900
    ) {
      throw new Error("INVALID_LEASE_SECONDS");
    }

    if (
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 20
    ) {
      throw new Error("INVALID_MAX_ATTEMPTS");
    }

    if (
      !(now instanceof Date) ||
      !Number.isFinite(now.getTime())
    ) {
      throw new Error("INVALID_CLAIM_TIME");
    }

    const leaseToken = crypto.randomUUID();

    const leaseUntil = new Date(
      now.getTime() + leaseSeconds * 1000
    );

    const query = {
      tenantId,
      status: "pending",
      recoveryAuditStatus: "completed",

      attempts: {
        $gte: 0,
        $lt: maxAttempts
      },

      // The record is due for publication.
      $and: [
        {
          $or: [
            { nextAttemptAt: { $lte: now } },
            { nextAttemptAt: null }
          ]
        },
        {
          $or: [
            { leaseUntil: { $lte: now } },
            { leaseUntil: null }
          ]
        }
      ]
    };

    const update = {
      $set: {
        leaseToken,
        leaseUntil,
        leasedAt: now,
        updatedAt: now
      },

      $inc: {
        attempts: 1
      }
    };

    const result = await collection.findOneAndUpdate(
      query,
      update,
      {
        sort: {
          nextAttemptAt: 1,
          createdAt: 1,
          _id: 1
        },
        returnDocument: "after"
      }
    );

    // MongoDB Node.js driver 6+ returns the
    // document directly by default.
    // Some older driver versions return { value }.
    const claimed =
      result && Object.prototype.hasOwnProperty.call(
        result,
        "value"
      )
        ? result.value
        : result;

    if (!claimed) {
      return null;
    }

    // Defensive validation of the returned claim.
    if (
      claimed.tenantId !== tenantId ||
      claimed.status !== "pending" ||
      claimed.leaseToken !== leaseToken
    ) {
      throw new Error("OUTBOX_LEASE_RESULT_INVALID");
    }

    
return {
  outboxId: claimed.outboxId,
  tenantId: claimed.tenantId,
  documentId: claimed.documentId,
  documentChecksum: claimed.documentChecksum,
  requestId: claimed.requestId,
  eventType: claimed.eventType,

  status: claimed.status,
  recoveryAuditStatus: claimed.recoveryAuditStatus,
  attempts: claimed.attempts,

  leaseToken,
  leaseUntil
};

  }

  
  function validateLease({ tenantId, outboxId, leaseToken, now }) {
    if (typeof tenantId !== "string" || !tenantId.trim()) {
      throw new Error("TENANT_ID_REQUIRED");
    }

    if (typeof outboxId !== "string" || !outboxId.trim()) {
      throw new Error("OUTBOX_ID_REQUIRED");
    }

    if (typeof leaseToken !== "string" || !leaseToken.trim()) {
      throw new Error("LEASE_TOKEN_REQUIRED");
    }

    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new Error("INVALID_UPDATE_TIME");
    }
  }

  function ownedLeaseFilter({ tenantId, outboxId, leaseToken, now }) {
    return {
      tenantId,
      outboxId,
      status: "pending",
      recoveryAuditStatus: "completed",
      leaseToken,
      leaseUntil: { $gt: now }
    };
  }

  /**
   * Call only after AWS SQS confirms SendMessage success.
   *
   * An expired or replaced lease cannot mark an
   * outbox record as dispatched.
   */
  async function markDispatched({
    tenantId,
    outboxId,
    leaseToken,
    sqsMessageId,
    now = new Date()
  }) {
    validateLease({ tenantId, outboxId, leaseToken, now });

    if (
      typeof sqsMessageId !== "string" ||
      !sqsMessageId.trim()
    ) {
      throw new Error("SQS_MESSAGE_ID_REQUIRED");
    }

    const result = await collection.updateOne(
      ownedLeaseFilter({ tenantId, outboxId, leaseToken, now }),
      {
        $set: {
          status: "dispatched",
          dispatchedAt: now,
          sqsMessageId,
          updatedAt: now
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
      throw new Error("OUTBOX_LEASE_NOT_OWNED");
    }

    return {
      outboxId,
      tenantId,
      status: "dispatched",
      sqsMessageId
    };
  }

  /**
   * Release a leased outbox record after a failed
   * SQS publication attempt.
   *
   * The attempts counter was incremented by claimOne().
   * This method must NOT increment it again.
   */
  async function releaseForRetry({
    tenantId,
    outboxId,
    leaseToken,
    attemptNumber,
    retryDelaySeconds = 30,
    failureCode = "SQS_PUBLISH_FAILED",
    now = new Date()
  }) {
    validateLease({ tenantId, outboxId, leaseToken, now });

    if (
      !Number.isSafeInteger(attemptNumber) ||
      attemptNumber < 1 ||
      attemptNumber > 20
    ) {
      throw new Error("INVALID_ATTEMPT_NUMBER");
    }

    if (
      !Number.isSafeInteger(retryDelaySeconds) ||
      retryDelaySeconds < 1 ||
      retryDelaySeconds > 3600
    ) {
      throw new Error("INVALID_RETRY_DELAY");
    }

    if (
      typeof failureCode !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,63}$/.test(failureCode)
    ) {
      throw new Error("INVALID_FAILURE_CODE");
    }

    const nextAttemptAt = new Date(
      now.getTime() + retryDelaySeconds * 1000
    );

    const result = await collection.updateOne(
      {
        ...ownedLeaseFilter({
          tenantId,
          outboxId,
          leaseToken,
          now
        }),
        attempts: attemptNumber
      },
      {
        $set: {
          nextAttemptAt,
          lastFailureCode: failureCode,
          lastFailedAt: now,
          updatedAt: now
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
      throw new Error("OUTBOX_LEASE_NOT_OWNED");
    }

    return {
      tenantId,
      outboxId,
      status: "pending",
      nextAttemptAt,
      attemptNumber
    };
  }

  
  /**
   * Read MongoDB immediately before attempting
   * SQS publication.
   *
   * This is a read-only ownership verification.
   * It does not renew, extend, or release a lease.
   *
   * Returns:
   *   true  - claim is still valid
   *   false - claim is stale, expired or not owned
   *
   * Database errors propagate to the caller.
   */
  async function verifyLeaseOwnership({
    tenantId,
    outboxId,
    leaseToken,
    attemptNumber,
    now = new Date()
  }) {
    validateLease({
      tenantId,
      outboxId,
      leaseToken,
      now
    });

    if (
      !Number.isSafeInteger(attemptNumber) ||
      attemptNumber < 1 ||
      attemptNumber > 20
    ) {
      throw new Error("INVALID_ATTEMPT_NUMBER");
    }

    const record = await collection.findOne(
      {
        tenantId,
        outboxId,
        status: "pending",
        recoveryAuditStatus: "completed",
        leaseToken,
        leaseUntil: { $gt: now },
        attempts: attemptNumber
      },
      {
        projection: {
          _id: 1,
          outboxId: 1,
          tenantId: 1,
          leaseToken: 1,
          leaseUntil: 1,
          attempts: 1
        }
      }
    );

    return record !== null;
  }

  return {
    claimOne,
    markDispatched,
    releaseForRetry,
    verifyLeaseOwnership
  };

return {
    claimOne
  };
}

module.exports = {
  createOutboxLeaseRepository
};

