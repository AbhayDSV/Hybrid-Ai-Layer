
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSafeToolExecutor
} = require("../../src/mcp/execution/safe-tool-executor");

// Enable read-only MCP mode for these tests.
// Preserve the original environment values.
const originalEnv = {
  MCP_ENABLED: process.env.MCP_ENABLED,
  MCP_READ_TOOLS_ENABLED: process.env.MCP_READ_TOOLS_ENABLED,
  MCP_WRITE_TOOLS_ENABLED: process.env.MCP_WRITE_TOOLS_ENABLED
};

process.env.MCP_ENABLED = "true";
process.env.MCP_READ_TOOLS_ENABLED = "true";
process.env.MCP_WRITE_TOOLS_ENABLED = "false";

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const ID = {
  authenticated: true,
  tenantId: "tenant-a",
  actorId: "employee-a",
  permissions: ["zoho:mail:read"]
};

const CONN = {
  tenantId: "tenant-a",
  actorId: "employee-a",
  connectionId: "conn-a",
  product: "mail",
  status: "authorized"
};

function setup({
  accounts = ["11"],
  failAudit = false
} = {}) {
  const calls = [];
  const audits = [];

  const client = {
    async listTools() {
      return {
        tools: [
          { name: "ZohoMail_getMailAccounts" },
          { name: "ZohoMail_listEmails" }
        ]
      };
    },

    async callTool(input) {
      calls.push(input.name);

      if (input.name === "ZohoMail_getMailAccounts") {
        return {
          structuredContent: {
            data: {
              data: accounts.map(accountId => ({
                accountId,
                enabled: true,
                mailboxStatus: "enabled"
              }))
            }
          },
          isError: false
        };
      }

      return {
        structuredContent: {
          data: {
            status: { code: 200 },
            data: []
          }
        },
        isError: false
      };
    },

    async close() {}
  };

  const execute = createSafeToolExecutor({
    connectionStore: {
      async getForIdentity(identity) {
        assert.equal(identity.actorId, "employee-a");
        assert.equal(identity.tenantId, "tenant-a");
        return CONN;
      }
    },

    authorizeTool: ({ toolName }) => ({
      operation: "read",
      toolName,
      product: "mail"
    }),

    connectForIdentity: async () => client,

    audit: async event => {
      if (failAudit) {
        throw new Error("DB_DOWN");
      }

      audits.push(event);
    }
  });

  return { execute, calls, audits };
}

// TEST 1: Authorized mailbox
test(
  "authorized mailbox can list messages and audits success",
  async () => {
    const { execute, calls, audits } = setup();

    await execute({
      identity: ID,
      product: "mail",
      toolName: "ZohoMail_listEmails",
      args: {
        path_variables: {
          accountId: "11"
        },
        query_params: {
          fields: "subject"
        }
      }
    });

    assert.deepEqual(calls, [
      "ZohoMail_getMailAccounts",
      "ZohoMail_listEmails"
    ]);

    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, "success");
  }
);

// TEST 2: Unauthorized mailbox
test(
  "unauthorized mailbox rejected before listing",
  async () => {
    const { execute, calls, audits } = setup();

    await assert.rejects(
      execute({
        identity: ID,
        product: "mail",
        toolName: "ZohoMail_listEmails",
        args: {
          path_variables: {
            accountId: "999"
          }
        }
      }),
      /MCP_ACCOUNT_OWNERSHIP_DENIED/
    );

    assert.deepEqual(calls, [
      "ZohoMail_getMailAccounts"
    ]);

    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, "failure");
  }
);

// TEST 3: Write mode must remain blocked
test(
  "cannot run in write mode",
  async () => {
    const { execute } = setup();

    const prior = process.env.MCP_WRITE_TOOLS_ENABLED;

    process.env.MCP_WRITE_TOOLS_ENABLED = "true";

    try {
      await assert.rejects(
        execute({
          identity: ID,
          product: "mail",
          toolName: "ZohoMail_listEmails"
        }),
        /MCP_SAFE_MODE_REQUIRED/
      );
    } finally {
      if (prior === undefined) {
        delete process.env.MCP_WRITE_TOOLS_ENABLED;
      } else {
        process.env.MCP_WRITE_TOOLS_ENABLED = prior;
      }
    }
  }
);
