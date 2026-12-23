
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
      attempts: claimed.attempts,

      leaseToken,
      leaseUntil
    };
  }

  return {
    claimOne
  };
}

module.exports = {
  createOutboxLeaseRepository
};

