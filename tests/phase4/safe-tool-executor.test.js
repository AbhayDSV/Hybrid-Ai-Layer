
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSafeToolExecutor
} = require("../../src/mcp/execution/safe-tool-executor");

const READ_TOOL = "ZohoMail_listEmails";
const WRITE_TOOL = "ZohoMail_sendEmail";

const identity = {
  authenticated: true,
  tenantId: "t1",
  actorId: "a1",
  permissions: ["zoho:mail:read"]
};

const originalFlags = {
  MCP_ENABLED: process.env.MCP_ENABLED,
  MCP_READ_TOOLS_ENABLED:
    process.env.MCP_READ_TOOLS_ENABLED,
  MCP_WRITE_TOOLS_ENABLED:
    process.env.MCP_WRITE_TOOLS_ENABLED
};

function enableReadOnlyMode() {
  process.env.MCP_ENABLED = "true";
  process.env.MCP_READ_TOOLS_ENABLED = "true";
  process.env.MCP_WRITE_TOOLS_ENABLED = "false";
}

function build(overrides = {}) {
  return createSafeToolExecutor({
    connectionStore: {
      getForIdentity: async () => ({
        tenantId: "t1",
        actorId: "a1",
        product: "mail",
        status: "authorized",
        connectionId: "c1"
      })
    },

    authorizeTool: ({ connection, toolName }) => ({
      operation: "read",
      product: connection.product,
      toolName,
      permission: "zoho:mail:read"
    }),

    connectForIdentity: async () => ({
      listTools: async () => ({
        tools: [{ name: READ_TOOL }]
      }),

      callTool: async () => ({
        content: []
      }),

      close: async () => {}
    }),

    audit: async () => {},

    ...overrides
  });
}

test.after(() => {
  for (const [name, value] of Object.entries(originalFlags)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

test("default flags deny calls", async () => {
  process.env.MCP_ENABLED = "false";
  process.env.MCP_READ_TOOLS_ENABLED = "false";
  process.env.MCP_WRITE_TOOLS_ENABLED = "false";

  await assert.rejects(
    build()({
      identity,
      product: "mail",
      toolName: READ_TOOL
    }),
    /MCP_SAFE_MODE_REQUIRED/
  );
});


test("per-user connector invoked only after policy", async () => {
  enableReadOnlyMode();

  let connectCount = 0;
  const executedTools = [];

  const execute = build({
    connectForIdentity: async (receivedIdentity) => {
      connectCount++;

      assert.equal(receivedIdentity.actorId, "a1");
      assert.equal(receivedIdentity.tenantId, "t1");

      return {
        listTools: async () => ({
          tools: [
            { name: "ZohoMail_getMailAccounts" },
            { name: READ_TOOL }
          ]
        }),

        callTool: async ({ name }) => {
          executedTools.push(name);

          // First, verify mailbox ownership.
          if (name === "ZohoMail_getMailAccounts") {
            return {
              structuredContent: {
                data: {
                  status: {
                    code: 200,
                    description: "success"
                  },
                  data: [
                    {
                      accountId: "11",
                      enabled: true,
                      mailboxStatus: "enabled"
                    }
                  ]
                }
              },
              isError: false
            };
          }

          // Then, execute the requested read operation.
          assert.equal(name, READ_TOOL);

          return {
            structuredContent: {
              data: {
                status: {
                  code: 200,
                  description: "success"
                },
                data: []
              }
            },
            isError: false
          };
        },

        close: async () => {}
      };
    }
  });

  await execute({
    identity,
    product: "mail",
    toolName: READ_TOOL,
    args: {
      path_variables: {
        accountId: "11"
      },
      query_params: {
        fields: "subject"
      }
    }
  });

  // The employee's connection should open only once.
  assert.equal(connectCount, 1);

  // Ownership verification must occur before reading emails.
  assert.deepEqual(executedTools, [
    "ZohoMail_getMailAccounts",
    READ_TOOL
  ]);
});


test("write decisions never execute", async () => {
  enableReadOnlyMode();

  let connectCount = 0;

  const execute = build({
    authorizeTool: () => ({
      operation: "write",
      product: "mail",
      toolName: WRITE_TOOL
    }),

    connectForIdentity: async () => {
      connectCount++;
      throw new Error("CONNECTION_SHOULD_NOT_OPEN");
    }
  });

  await assert.rejects(
    execute({
      identity,
      product: "mail",
      toolName: WRITE_TOOL
    }),
    /WRITE_TOOLS_DISABLED/
  );

  assert.equal(connectCount, 0);
});

test("unauthenticated identities denied", async () => {
  enableReadOnlyMode();

  await assert.rejects(
    build()({
      identity: {
        ...identity,
        authenticated: false
      },
      product: "mail",
      toolName: READ_TOOL
    }),
    /TRUSTED_IDENTITY_REQUIRED/
  );
});

test("authorization mismatch blocks MCP connection", async () => {
  enableReadOnlyMode();

  let connectCount = 0;

  const execute = build({
    authorizeTool: () => ({
      operation: "read",
      product: "crm",
      toolName: READ_TOOL
    }),

    connectForIdentity: async () => {
      connectCount++;
      throw new Error("CONNECTION_SHOULD_NOT_OPEN");
    }
  });

  await assert.rejects(
    execute({
      identity,
      product: "mail",
      toolName: READ_TOOL
    }),
    /MCP_TOOL_AUTHORIZATION_MISMATCH/
  );

  assert.equal(connectCount, 0);
});

test("unadvertised tool is never executed", async () => {
  enableReadOnlyMode();

  let callCount = 0;

  const execute = build({
    connectForIdentity: async () => ({
      listTools: async () => ({
        tools: []
      }),

      callTool: async () => {
        callCount++;
        return { content: [] };
      },

      close: async () => {}
    })
  });

  await assert.rejects(
    execute({
      identity,
      product: "mail",
      toolName: READ_TOOL
    }),
    /TOOL_NOT_ADVERTISED/
  );

  assert.equal(callCount, 0);
});
