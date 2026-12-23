
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  validateMcpIdentity,
  requireMcpPermission
} = require("../../src/mcp/auth/identity-policy");

const employee = {
  tenantId: "tenant-a",
  actorId: "employee-a",
  permissions: ["zoho:mail:read"]
};

test("P4-C3: valid employee identity accepted", () => {
  const result = validateMcpIdentity(employee);

  assert.equal(result.tenantId, "tenant-a");
  assert.equal(result.actorId, "employee-a");
});

test("P4-C4: shared development identity rejected", () => {
  assert.throws(
    () => validateMcpIdentity({
      ...employee,
      actorId: "local-api-client"
    }),
    /MCP_USER_IDENTITY_REQUIRED/
  );
});

test("P4-C5: missing tenant rejected", () => {
  assert.throws(
    () => validateMcpIdentity({
      ...employee,
      tenantId: ""
    }),
    /MCP_IDENTITY_INVALID/
  );
});

test("P4-C6: unauthorized Mail access rejected", () => {
  assert.throws(
    () => requireMcpPermission(
      employee,
      "zoho:mail:write"
    ),
    /MCP_PERMISSION_DENIED/
  );
});

test("P4-C7: Mail read access allowed", () => {
  const result = requireMcpPermission(
    employee,
    "zoho:mail:read"
  );

  assert.equal(result.actorId, "employee-a");
});

test("P4-C8: permission values validated", () => {
  assert.throws(
    () => validateMcpIdentity({
      ...employee,
      permissions: ["zoho:mail:read", null]
    }),
    /MCP_PERMISSIONS_INVALID/
  );
});


