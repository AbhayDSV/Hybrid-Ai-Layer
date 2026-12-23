
const crypto = require("node:crypto");

const COLLECTION = "document_processing_outbox";

function createProcessingOutboxRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const collection = db.collection(COLLECTION);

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

    // Atomic upsert: the same document content gets
    // only one outbox request per tenant/document.
    //
    // If a duplicate already exists, never reset its
    // processing status or create another dispatch.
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
      requestId: record.requestId,
      status: record.status,
      created: result.upsertedCount === 1
    };
  }

  return {
    initializeIndexes,
    createPendingProcessingRequest
  };
}

module.exports = {
  COLLECTION,
  createProcessingOutboxRepository
};

