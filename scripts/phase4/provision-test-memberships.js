
"use strict";

require("dotenv").config({ quiet: true });

const {
  connectMongoDB,
  closeMongoDB
} = require("../../src/config/mongodb");

async function main() {
  const tenantId =
    process.env.MCP_TEST_TENANT_ID;

  const employeeA =
    process.env.MCP_TEST_EMPLOYEE_A_SUB;

  const employeeB =
    process.env.MCP_TEST_EMPLOYEE_B_SUB;

  if (
    !tenantId ||
    !employeeA ||
    !employeeB ||
    employeeA === employeeB
  ) {
    throw new Error("INVALID_TEST_MEMBERSHIP_CONFIG");
  }

  if (
    process.env.MCP_PROVISION_TEST_USERS !== "true"
  ) {
    throw new Error("TEST_PROVISIONING_DISABLED");
  }

  // Protect against accidentally modifying production.
  if (process.env.NODE_ENV === "production") {
    throw new Error("PRODUCTION_PROVISIONING_DENIED");
  }

  if (process.env.MONGODB_DB !== "hybrid_ai_gateway") {
  throw new Error("UNEXPECTED_DATABASE");
}

if (process.env.MCP_PROVISION_TEST_USERS !== "true") {
  throw new Error("TEST_PROVISIONING_DISABLED");
}

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_PROVISIONING_DENIED");
}

if (process.env.MONGODB_DB !== "hybrid_ai_gateway") {
  throw new Error("UNEXPECTED_DATABASE");
}

  const db = await connectMongoDB();

  const collection =
    db.collection("mcp_employee_memberships");

  await collection.createIndex(
    { cognitoSub: 1 },
    {
      unique: true,
      name: "unique_cognito_employee"
    }
  );

  for (const sub of [employeeA, employeeB]) {
    // Insert only. Do not overwrite an existing
    // employee's tenant or permissions.
    try {
      await collection.insertOne({
        cognitoSub: sub,
        tenantId,
        status: "active",
        permissions: ["zoho:mail:read"],
        createdAt: new Date()
      });

      console.log("MEMBERSHIP_CREATED");

    } catch (error) {
      if (error.code === 11000) {
        console.log("MEMBERSHIP_ALREADY_EXISTS");
      } else {
        throw error;
      }
    }
  }

  console.log("TEST_MEMBERSHIP_SETUP_COMPLETE");
}


main()
  .catch(error => {
    const knownErrors = new Set([
      "INVALID_TEST_MEMBERSHIP_CONFIG",
      "TEST_PROVISIONING_DISABLED",
      "PRODUCTION_PROVISIONING_DENIED",
      "DEVELOPMENT_DATABASE_REQUIRED",
      "UNEXPECTED_DATABASE",
      "MongoDB configuration is missing"
    ]);

    const reason = String(error.message || "");

    console.error("PROVISIONING_FAILED", {
      name: error.name,
      code: String(error.code || "UNKNOWN"),
      reason: knownErrors.has(reason)
        ? reason
        : "DATABASE_OR_UNEXPECTED_ERROR"
    });

    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongoDB();
  });


