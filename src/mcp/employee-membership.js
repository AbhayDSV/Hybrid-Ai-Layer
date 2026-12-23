
"use strict";

function createEmployeeMembershipRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MCP_DATABASE_REQUIRED");
  }

  const collection = db.collection("mcp_employee_memberships");

  async function findMembership(cognitoSub) {
    if (
      typeof cognitoSub !== "string" ||
      !cognitoSub.trim()
    ) {
      throw new Error("COGNITO_SUB_REQUIRED");
    }

    const records = await collection
      .find({
        cognitoSub,
        status: "active"
      })
      .limit(2)
      .toArray();

    // For the initial single-organization deployment,
    // do not guess which membership to select.
    if (records.length === 0) {
      throw new Error("MCP_MEMBERSHIP_NOT_FOUND");
    }

    if (records.length !== 1) {
      throw new Error("MCP_MEMBERSHIP_AMBIGUOUS");
    }

    const record = records[0];

    if (
      typeof record.tenantId !== "string" ||
      !record.tenantId.trim() ||
      !Array.isArray(record.permissions) ||
      !record.permissions.every(
        p => typeof p === "string" && p.trim()
      )
    ) {
      throw new Error("MCP_MEMBERSHIP_INVALID");
    }

    return Object.freeze({
      tenantId: record.tenantId,
      actorId: cognitoSub,
      status: "active",
      permissions: Object.freeze([
        ...new Set(record.permissions)
      ])
    });
  }

  return Object.freeze({
    findMembership
  });
}

module.exports = {
  createEmployeeMembershipRepository
};

