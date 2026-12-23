"use strict";

const { isRole } = require("../roles");

// Uses the same collection the Cognito middleware reads,
// so a membership written here is effective immediately.
function createMemberRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MEMBER_DATABASE_REQUIRED");
  }

  const collection = db.collection("mcp_employee_memberships");

  const PROJECTION = {
    _id: 0,
    cognitoSub: 1,
    tenantId: 1,
    email: 1,
    role: 1,
    status: 1,
    createdAt: 1,
    updatedAt: 1
  };

  async function indexes() {
    await collection.createIndex({ tenantId: 1, email: 1 });
    await collection.createIndex({ cognitoSub: 1, status: 1 });
  }

  async function listForTenant(tenantId) {
    return collection
      .find({ tenantId }, { projection: PROJECTION })
      .sort({ createdAt: -1 })
      .limit(1000)
      .toArray();
  }

  async function findActiveBySub(cognitoSub) {
    return collection
      .find(
        { cognitoSub, status: "active" },
        { projection: PROJECTION }
      )
      .limit(2)
      .toArray();
  }

  async function upsert({ cognitoSub, tenantId, email, role, createdBy }) {
    if (
      typeof cognitoSub !== "string" ||
      !cognitoSub ||
      typeof tenantId !== "string" ||
      !tenantId ||
      !isRole(role)
    ) {
      throw new Error("MEMBER_INVALID");
    }

    // A user may hold only one active membership; the
    // Cognito middleware rejects ambiguous memberships.
    const active = await findActiveBySub(cognitoSub);

    if (active.some(member => member.tenantId !== tenantId)) {
      throw new Error("MEMBER_BELONGS_TO_OTHER_TENANT");
    }

    const now = new Date();

    await collection.updateOne(
      { cognitoSub, tenantId },
      {
        $set: {
          email: email || null,
          role,
          status: "active",
          updatedAt: now
        },
        $setOnInsert: {
          cognitoSub,
          tenantId,
          permissions: [],
          createdBy: createdBy || null,
          createdAt: now
        }
      },
      { upsert: true }
    );

    return collection.findOne(
      { cognitoSub, tenantId },
      { projection: PROJECTION }
    );
  }

  async function update(tenantId, cognitoSub, { role, status }) {
    const changes = { updatedAt: new Date() };

    if (role !== undefined) {
      if (!isRole(role)) throw new Error("MEMBER_INVALID");
      changes.role = role;
    }

    if (status !== undefined) {
      if (!["active", "disabled"].includes(status)) {
        throw new Error("MEMBER_INVALID");
      }

      changes.status = status;
    }

    const result = await collection.findOneAndUpdate(
      { tenantId, cognitoSub },
      { $set: changes },
      {
        returnDocument: "after",
        projection: PROJECTION
      }
    );

    if (!result) {
      throw new Error("MEMBER_NOT_FOUND");
    }

    return result;
  }

  async function get(tenantId, cognitoSub) {
    return collection.findOne(
      { tenantId, cognitoSub },
      { projection: PROJECTION }
    );
  }

  async function countByTenant() {
    return collection.aggregate([
      { $match: { status: "active" } },
      { $group: { _id: "$tenantId", members: { $sum: 1 } } }
    ]).toArray();
  }

  return Object.freeze({
    indexes,
    listForTenant,
    upsert,
    update,
    get,
    countByTenant
  });
}

module.exports = {
  createMemberRepository
};
