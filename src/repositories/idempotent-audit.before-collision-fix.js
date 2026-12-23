
const COLLECTION = "ai_audit_logs";

function createIdempotentAuditRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const collection = db.collection(COLLECTION);

  async function initializeIndexes() {
    // Legacy audit records without eventId are excluded.
    // Prevents conflicts with existing audit history.
    await collection.createIndex(
      {
        tenantId: 1,
        eventId: 1
      },
      {
        unique: true,
        name: "unique_tenant_audit_event",
        partialFilterExpression: {
          eventId: { $type: "string" }
        }
      }
    );
  }

  async function insertAuditOnce({
    tenantId,
    eventId,
    requestId,
    event,
    provider,
    status,
    details = {}
  }) {
    for (const value of [
      tenantId,
      eventId,
      requestId,
      event,
      provider,
      status
    ]) {
      if (
        typeof value !== "string" ||
        !value.trim()
      ) {
        throw new Error("INVALID_AUDIT_EVENT");
      }
    }

    if (
      details === null ||
      typeof details !== "object" ||
      Array.isArray(details)
    ) {
      throw new Error("INVALID_AUDIT_DETAILS");
    }

    // Avoid accepting arbitrary MongoDB operators
    // or reserved audit identifiers in details.
    const now = new Date();

    const document = {
      tenantId,
      eventId,
      requestId,
      event,
      provider,
      status,
      details,
      timestamp: now
    };

    try {
      const result = await collection.updateOne(
        {
          tenantId,
          eventId
        },
        {
          $setOnInsert: document
        },
        {
          upsert: true
        }
      );

      return {
        eventId,
        created: result.upsertedCount === 1
      };
    } catch (error) {
      // Concurrent writers may race to insert the
      // same event. Confirm that the exact event
      // already exists before treating it as a retry.
      if (error.code !== 11000) {
        throw error;
      }

      const existing = await collection.findOne({
        tenantId,
        eventId
      });

      if (!existing) {
        throw error;
      }

      return {
        eventId,
        created: false
      };
    }
  }

  return {
    initializeIndexes,
    insertAuditOnce
  };
}

module.exports = {
  createIdempotentAuditRepository
};

