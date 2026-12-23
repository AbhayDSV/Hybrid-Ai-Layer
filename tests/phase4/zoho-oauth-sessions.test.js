
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createZohoOAuthSessions
} = require("../../src/mcp/auth/zoho-oauth-sessions");

function mockDb() {
  const records = [];

  return {
    collection(name) {
      assert.equal(name, "mcp_zoho_oauth_attempts");

      return {
        async createIndex() {},

        async insertOne(record) {
          records.push(record);
        },

        async findOneAndDelete(filter) {
          const index = records.findIndex(record =>
            record.stateHash === filter.stateHash &&
            record.tenantId === filter.tenantId &&
            record.actorId === filter.actorId &&
            record.product === filter.product &&
            record.status === filter.status &&
            record.expiresAt > filter.expiresAt.$gt
          );

          if (index === -1) return null;

          return records.splice(index, 1)[0];
        }
      };
    }
  };
}

const employeeA = {
  authenticated: true,
  tenantId: "organization-1",
  actorId: "employee-a",
  permissions: ["zoho:mail:read"]
};

const employeeB = {
  ...employeeA,
  actorId: "employee-b"
};

test("P4-C38: employee can start OAuth", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  await sessions.initializeIndexes();

  const result = await sessions.createAttempt(
    employeeA,
    "mail"
  );

  assert.ok(result.state.length >= 32);
  assert.equal(result.expiresInSeconds, 300);
});

test("P4-C39: own OAuth attempt consumed", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  const attempt = await sessions.createAttempt(
    employeeA,
    "mail"
  );

  const result = await sessions.consumeAttempt(
    employeeA,
    "mail",
    attempt.state
  );

  assert.equal(result.actorId, "employee-a");
});

test("P4-C40: Employee B cannot consume A attempt", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  const attempt = await sessions.createAttempt(
    employeeA,
    "mail"
  );

  await assert.rejects(
    sessions.consumeAttempt(
      employeeB,
      "mail",
      attempt.state
    ),
    /OAUTH_ATTEMPT_NOT_FOUND/
  );

  // Failed foreign attempt must not consume A's state.
  const result = await sessions.consumeAttempt(
    employeeA,
    "mail",
    attempt.state
  );

  assert.equal(result.actorId, "employee-a");
});

test("P4-C41: OAuth state cannot be replayed", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  const attempt = await sessions.createAttempt(
    employeeA,
    "mail"
  );

  await sessions.consumeAttempt(
    employeeA,
    "mail",
    attempt.state
  );

  await assert.rejects(
    sessions.consumeAttempt(
      employeeA,
      "mail",
      attempt.state
    ),
    /OAUTH_ATTEMPT_NOT_FOUND/
  );
});

test("P4-C42: unauthenticated request rejected", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  await assert.rejects(
    sessions.createAttempt(
      { ...employeeA, authenticated: false },
      "mail"
    ),
    /MCP_TRUSTED_IDENTITY_REQUIRED/
  );
});

test("P4-C43: unauthorized product rejected", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  await assert.rejects(
    sessions.createAttempt(employeeA, "crm"),
    /OAUTH_PRODUCT_DISABLED/
  );
});

test("P4-C44: missing permission rejected", async () => {
  const sessions = createZohoOAuthSessions(mockDb());

  await assert.rejects(
    sessions.createAttempt(
      { ...employeeA, permissions: [] },
      "mail"
    ),
    /OAUTH_PERMISSION_DENIED/
  );
});

