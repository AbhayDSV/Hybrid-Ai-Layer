"use strict";

// Audit trail for administrative actions: document
// uploads and deletes, member and tenant changes.

function createActivityLogRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("ACTIVITY_LOG_DATABASE_REQUIRED");
  }

  const collection = db.collection("admin_activity_logs");

  async function indexes() {
    await collection.createIndex({ tenantId: 1, createdAt: -1 });
  }

  async function record({
    tenantId,
    requestId,
    actor,
    action,
    target = null,
    outcome = "success",
    details = {}
  }) {
    if (!tenantId || !requestId || !actor?.actorId || !action) {
      throw new Error("ACTIVITY_LOG_INVALID");
    }

    await collection.insertOne(
      {
        tenantId,
        requestId,
        actorId: actor.actorId,
        actorEmail: actor.email || null,
        actorRole: actor.role || null,
        action,
        target,
        outcome,
        details,
        createdAt: new Date()
      },
      { writeConcern: { w: "majority" } }
    );
  }

  async function list({ tenantId, limit, skip } = {}) {
    const filter = tenantId ? { tenantId } : {};
    const size = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    const offset = Math.max(Number.parseInt(skip, 10) || 0, 0);

    const [items, total] = await Promise.all([
      collection
        .find(filter, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .skip(offset)
        .limit(size)
        .toArray(),
      collection.countDocuments(filter)
    ]);

    return { items, total, limit: size, skip: offset };
  }

  return Object.freeze({
    indexes,
    record,
    list
  });
}

module.exports = {
  createActivityLogRepository
};
