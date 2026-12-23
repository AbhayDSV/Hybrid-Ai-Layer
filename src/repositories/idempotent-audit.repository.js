
const {
  isDeepStrictEqual
} = require("node:util");

const COLLECTION = "ai_audit_logs";

const WRITE_OPTIONS = {
  upsert: true,
  writeConcern: { w: "majority" }
};

function createIdempotentAuditRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MONGODB_DATABASE_REQUIRED");
  }

  const collection = db.collection(COLLECTION);

  async function initializeIndexes() {
    await collection.createIndex(
      { tenantId: 1, eventId: 1 },
      {
        unique: true,
        name: "unique_tenant_audit_event",
        partialFilterExpression: {
          eventId: { $type: "string" }
        }
      }
    );
  }

  function validateAuditEvent(input) {
    const {
      tenantId,
      eventId,
      requestId,
      event,
      provider,
      status,
      details = {}
    } = input;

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

    return {
      tenantId,
      eventId,
      requestId,
      event,
      provider,
      status,
      details
    };
  }

  function matchesExisting(existing, expected) {
    if (!existing) return false;

    // Timestamp and MongoDB _id are intentionally
    // excluded because they are generated at insertion.
    const fields = [
      "tenantId",
      "eventId",
      "requestId",
      "event",
      "provider",
      "status"
    ];

    for (const field of fields) {
      if (existing[field] !== expected[field]) {
        return false;
      }
    }

    return isDeepStrictEqual(
      existing.details,
      expected.details
    );
  }

  async function verifyExistingEvent(expected) {
    const existing = await collection.findOne({
      tenantId: expected.tenantId,
      eventId: expected.eventId
    });

    if (!existing) {
      throw new Error("AUDIT_EVENT_NOT_FOUND_AFTER_RETRY");
    }

    if (!matchesExisting(existing, expected)) {
      const error = new Error("AUDIT_EVENT_ID_COLLISION");
      error.code = "AUDIT_EVENT_ID_COLLISION";
      throw error;
    }

    return {
      eventId: expected.eventId,
      created: false
    };
  }

  async function insertAuditOnce(input) {
    const expected = validateAuditEvent(input);

    const document = {
      ...expected,
      timestamp: new Date()
    };

    try {
      const result = await collection.updateOne(
        {
          tenantId: expected.tenantId,
          eventId: expected.eventId
        },
        {
          $setOnInsert: document
        },
        WRITE_OPTIONS
      );

      if (result.upsertedCount === 1) {
        return {
          eventId: expected.eventId,
          created: true
        };
      }

      // Matched an existing event. Never assume
      // that its contents match this request.
      return await verifyExistingEvent(expected);

    } catch (error) {
      // Concurrent insert attempts can produce E11000.
      // Verify the existing record before accepting it.
      if (error.code === 11000) {
        return await verifyExistingEvent(expected);
      }

      throw error;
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
