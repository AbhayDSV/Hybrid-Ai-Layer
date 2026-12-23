
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  validateZohoAccountMapping
} = require(
  "../../src/mcp/auth/zoho-account-policy"
);

const authContext = {
  tenantId: "tenant-a",
  actorId: "employee-a",
  permissions: ["zoho:mail:read"]
};

const connection = {
  tenantId: "tenant-a",
  actorId: "employee-a",
  connectionId: "connection-a",
  product: "mail",
  status: "authorized"
};

test("P4-C9: own Zoho connection accepted", () => {
  const result = validateZohoAccountMapping({
    authContext,
    connection
  });

  assert.equal(result.connectionId, "connection-a");
});

test("P4-C10: cross-tenant connection rejected", () => {
  assert.throws(
    () => validateZohoAccountMapping({
      authContext,
      connection: {
        ...connection,
        tenantId: "tenant-b"
      }
    }),
    /ZOHO_CROSS_TENANT_ACCESS_DENIED/
  );
});

test("P4-C11: cross-user connection rejected", () => {
  assert.throws(
    () => validateZohoAccountMapping({
      authContext,
      connection: {
        ...connection,
        actorId: "employee-b"
      }
    }),
    /ZOHO_CROSS_USER_ACCESS_DENIED/
  );
});

test("P4-C12: unauthorized connection rejected", () => {
  assert.throws(
    () => validateZohoAccountMapping({
      authContext,
      connection: {
        ...connection,
        status: "expired"
      }
    }),
    /ZOHO_CONNECTION_NOT_AUTHORIZED/
  );
});

test("P4-C13: missing product permission rejected", () => {
  assert.throws(
    () => validateZohoAccountMapping({
      authContext,
      connection: {
        ...connection,
        product: "crm"
      }
    }),
    /ZOHO_PRODUCT_PERMISSION_DENIED/
  );
});

test("P4-C14: unsupported Zoho product rejected", () => {
  assert.throws(
    () => validateZohoAccountMapping({
      authContext,
      connection: {
        ...connection,
        product: "unknown"
      }
    }),
    /ZOHO_PRODUCT_NOT_SUPPORTED/
  );
});

