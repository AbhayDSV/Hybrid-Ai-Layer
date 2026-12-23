
const crypto = require("node:crypto");

const COLLECTION = "document_processing_outbox";

function createProcessingOutboxRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const collection = db.collection(COLLECTION);

  // --------------------------------------------------
  // 1. Initialize MongoDB indexes
  // --------------------------------------------------
  async function initializeIndexes() {
    await collection.createIndex(
      {
        tenantId: 1,
        documentId: 1,
        documentChecksum: 1
      },
      {
        unique: true,
        name: "unique_document_processing_request"
      }
    );

    await collection.createIndex(
      { status: 1, nextAttemptAt: 1 },
      { name: "outbox_pending_dispatch" }
    );

    await collection.createIndex(
      { status: 1, leaseUntil: 1 },
      { name: "outbox_lease_recovery" }
    );
  }

  // --------------------------------------------------
  // 2. Create a pending processing request
  // --------------------------------------------------
  async function createPendingProcessingRequest({
    tenantId,
    documentId,
    documentChecksum,
    requestId
  }) {
    for (const value of [
      tenantId,
      documentId,
      documentChecksum,
      requestId
    ]) {
      if (typeof value !== "string" || !value.trim()) {
        throw new Error("INVALID_OUTBOX_REQUEST");
      }
    }

    if (!/^[a-f0-9]{64}$/i.test(documentChecksum)) {
      throw new Error("INVALID_DOCUMENT_CHECKSUM");
    }

    const now = new Date();

    const identity = {
      tenantId,
      documentId,
      documentChecksum: documentChecksum.toLowerCase()
    };

    const outboxId = crypto.randomUUID();

    // Atomic upsert prevents duplicate processing requests.
    // Existing records retain their original status and request ID.
    const result = await collection.updateOne(
      identity,
      {
        $setOnInsert: {
          outboxId,
          ...identity,
          requestId,
          eventType: "DOCUMENT_PROCESSING_REQUESTED",
          schemaVersion: 1,

          status: "pending",
          attempts: 0,
          nextAttemptAt: now,
          leaseUntil: null,

          recoveryAuditStatus: "pending",
          recoveryAuditCompletedAt: null,

          createdAt: now,
          updatedAt: now
        }
      },
      { upsert: true }
    );

    const record = await collection.findOne(identity);

    if (!record) {
      throw new Error("OUTBOX_RECORD_NOT_FOUND");
    }

    return {
      outboxId: record.outboxId,
      tenantId: record.tenantId,
      documentId: record.documentId,
      documentChecksum: record.documentChecksum,

      // Preserve the original request ID across retries.
      requestId: record.requestId,

      status: record.status,

      // Older records may not have audit-state fields.
      recoveryAuditStatus:
        record.recoveryAuditStatus ?? "pending",

      recoveryAuditCompletedAt:
        record.recoveryAuditCompletedAt ?? null,

      created: result.upsertedCount === 1
    };
  }

  // --------------------------------------------------
  // 3. Mark recovery audit as completed
  // --------------------------------------------------
  async function markRecoveryAuditCompleted({
    tenantId,
    outboxId
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      typeof outboxId !== "string" ||
      !outboxId.trim()
    ) {
      throw new Error("INVALID_OUTBOX_AUDIT_REQUEST");
    }

    const now = new Date();

    const result = await collection.updateOne(
      {
        tenantId,
        outboxId,
        recoveryAuditStatus: "pending"
      },
      {
        $set: {
          recoveryAuditStatus: "completed",
          recoveryAuditCompletedAt: now,
          updatedAt: now
        }
      }
    );

    return result.modifiedCount === 1;
  }

  // --------------------------------------------------
  // 4. Read audit state and initialize legacy records
  // --------------------------------------------------
  async function getRecoveryAuditState({
    tenantId,
    outboxId
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      typeof outboxId !== "string" ||
      !outboxId.trim()
    ) {
      throw new Error("INVALID_OUTBOX_AUDIT_REQUEST");
    }

    // Initialize audit status only when an older record
    // does not contain the recoveryAuditStatus field.
    //
    // Do not change SQS dispatch status or attempts.
    await collection.updateOne(
      {
        tenantId,
        outboxId,
        recoveryAuditStatus: { $exists: false }
      },
      {
        $set: {
          recoveryAuditStatus: "pending",
          recoveryAuditCompletedAt: null
        }
      }
    );

    // Re-read the current persisted state in case
    // another worker completed the audit concurrently.
    const record = await collection.findOne(
      {
        tenantId,
        outboxId
      },
      {
        projection: {
          _id: 0,
          tenantId: 1,
          outboxId: 1,
          documentId: 1,
          requestId: 1,
          recoveryAuditStatus: 1,
          recoveryAuditCompletedAt: 1
        }
      }
    );

    if (!record) {
      throw new Error("OUTBOX_RECORD_NOT_FOUND");
    }

    if (
      record.recoveryAuditStatus !== "pending" &&
      record.recoveryAuditStatus !== "completed"
    ) {
      throw new Error("OUTBOX_AUDIT_STATE_INVALID");
    }

    return record;
  }

  return {
    initializeIndexes,
    createPendingProcessingRequest,
    markRecoveryAuditCompleted,
    getRecoveryAuditState
  };
}

module.exports = {
  COLLECTION,
  createProcessingOutboxRepository
};
