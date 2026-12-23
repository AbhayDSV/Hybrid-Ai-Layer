"use strict";

const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,62}$/;

function createTenantRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("TENANT_DATABASE_REQUIRED");
  }

  const collection = db.collection("tenants");

  async function indexes() {
    await collection.createIndex(
      { tenantId: 1 },
      { unique: true }
    );
  }

  async function get(tenantId) {
    if (typeof tenantId !== "string" || !tenantId) {
      return null;
    }

    return collection.findOne(
      { tenantId },
      { projection: { _id: 0 } }
    );
  }

  async function list() {
    return collection
      .find({}, { projection: { _id: 0 } })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();
  }

  async function create({ tenantId, name, createdBy }) {
    if (
      typeof tenantId !== "string" ||
      !TENANT_ID_PATTERN.test(tenantId) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 120
    ) {
      throw new Error("TENANT_INVALID");
    }

    const now = new Date();

    const tenant = {
      tenantId,
      name: name.trim(),
      status: "active",
      createdBy: createdBy || null,
      createdAt: now,
      updatedAt: now
    };

    try {
      await collection.insertOne(tenant);
    } catch (error) {
      if (error?.code === 11000) {
        throw new Error("TENANT_ALREADY_EXISTS");
      }

      throw error;
    }

    const { _id, ...safe } = tenant;
    return safe;
  }

  async function update(tenantId, { name, status }) {
    const changes = { updatedAt: new Date() };

    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim() || name.length > 120) {
        throw new Error("TENANT_INVALID");
      }

      changes.name = name.trim();
    }

    if (status !== undefined) {
      if (!["active", "suspended"].includes(status)) {
        throw new Error("TENANT_INVALID");
      }

      changes.status = status;
    }

    const result = await collection.findOneAndUpdate(
      { tenantId },
      { $set: changes },
      {
        returnDocument: "after",
        projection: { _id: 0 }
      }
    );

    if (!result) {
      throw new Error("TENANT_NOT_FOUND");
    }

    return result;
  }

  return Object.freeze({
    indexes,
    get,
    list,
    create,
    update
  });
}

module.exports = {
  TENANT_ID_PATTERN,
  createTenantRepository
};
