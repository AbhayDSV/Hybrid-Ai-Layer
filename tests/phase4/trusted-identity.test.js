
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createTrustedMcpIdentity
} = require("../../src/mcp/auth/trusted-identity");

const claims = {
  verified: true,
  issuer: "test-identity-provider",
  subject: "employee-a",
  tenantId: "tenant-a"
};

test("P4-C15: verified employee accepted", () => {
  const result = createTrustedMcpIdentity({
    verifiedClaims: claims,
    permissions: ["zoho:mail:read"]
  });

  assert.equal(result.actorId, "employee-a");
  assert.equal(result.tenantId, "tenant-a");
  assert.equal(result.authenticated, true);
});

test("P4-C16: unverified identity rejected", () => {
  assert.throws(
    () => createTrustedMcpIdentity({
      verifiedClaims: {
        ...claims,
        verified: false
      },
      permissions: ["zoho:mail:read"]
    }),
    /UNVERIFIED_MCP_IDENTITY/
  );
});

test("P4-C17: missing issuer rejected", () => {
  assert.throws(
    () => createTrustedMcpIdentity({
      verifiedClaims: {
        ...claims,
        issuer: ""
      },
      permissions: ["zoho:mail:read"]
    }),
    /UNVERIFIED_MCP_IDENTITY/
  );
});

test("P4-C18: missing employee identity rejected", () => {
  assert.throws(
    () => createTrustedMcpIdentity({
      verifiedClaims: {
        ...claims,
        subject: ""
      },
      permissions: ["zoho:mail:read"]
    }),
    /UNVERIFIED_MCP_IDENTITY/
  );
});

test("P4-C19: shared development identity rejected", () => {
  assert.throws(
    () => createTrustedMcpIdentity({
      verifiedClaims: {
        ...claims,
        subject: "local-api-client"
      },
      permissions: ["zoho:mail:read"]
    }),
    /MCP_USER_IDENTITY_REQUIRED/
  );
});

test("P4-C20: claims do not grant extra permissions", () => {
  const result = createTrustedMcpIdentity({
    verifiedClaims: claims,
    permissions: ["zoho:mail:read"]
  });

  assert.equal(
    result.permissions.includes("zoho:mail:write"),
    false
  );
});

