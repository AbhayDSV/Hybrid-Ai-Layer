
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getToolPolicy,
  filterAllowedTools
} = require(
  "../../src/mcp/registry/zoho-tool-registry"
);

const {
  authorizeZohoTool
} = require(
  "../../src/mcp/policies/zoho-tool-policy"
);

// --------------------------------------------------
// Test identity
// --------------------------------------------------

const authContext = {
  authenticated: true,
  tenantId: "tenant-a",
  actorId: "employee-a",
  permissions: ["zoho:mail:read"]
};

const connection = {
  tenantId: "tenant-a",
  actorId: "employee-a",
  product: "mail",
  connectionId: "connection-a",
  status: "authorized"
};

// --------------------------------------------------
// Environment setup
// --------------------------------------------------

const originalEnabled = process.env.MCP_ENABLED;
const originalRead = process.env.MCP_READ_TOOLS_ENABLED;
const originalWrite = process.env.MCP_WRITE_TOOLS_ENABLED;

function setReadOnlyMode() {
  process.env.MCP_ENABLED = "true";
  process.env.MCP_READ_TOOLS_ENABLED = "true";
  process.env.MCP_WRITE_TOOLS_ENABLED = "false";
}

test.after(() => {
  for (const [name, value] of [
    ["MCP_ENABLED", originalEnabled],
    ["MCP_READ_TOOLS_ENABLED", originalRead],
    ["MCP_WRITE_TOOLS_ENABLED", originalWrite]
  ]) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

// --------------------------------------------------
// Registry tests
// --------------------------------------------------

test("P4-C21: Mail read tool registered", () => {
  const result = getToolPolicy(
    "mail",
    "ZohoMail_listEmails"
  );

  assert.equal(result.operation, "read");
  assert.equal(result.product, "mail");
  assert.equal(result.toolName, "ZohoMail_listEmails");
  assert.equal(result.permission, "zoho:mail:read");
});

test("P4-C22: Mail write tool rejected", () => {
  assert.throws(
    () => getToolPolicy(
      "mail",
      "ZohoMail_sendEmail"
    ),
    /MCP_TOOL_NOT_ALLOWED/
  );

  assert.throws(
    () => getToolPolicy(
      "mail",
      "ZohoMail_deleteEmail"
    ),
    /MCP_TOOL_NOT_ALLOWED/
  );
});

test("P4-C23: CRM not enabled yet", () => {
  assert.throws(
    () => getToolPolicy(
      "crm",
      "ZohoCRM_createLead"
    ),
    /MCP_TOOL_NOT_ALLOWED/
  );
});

test("P4-C24: discovery filters unsafe tools", () => {
  const tools = filterAllowedTools("mail", [
    { name: "ZohoMail_listEmails" },
    { name: "ZohoMail_sendEmail" },
    { name: "ZohoMail_deleteEmail" },
    { name: "ZohoMail_updateUserDisplayNameAdmin" }
  ]);

  assert.deepEqual(
    tools.map(tool => tool.name),
    ["ZohoMail_listEmails"]
  );
});

// --------------------------------------------------
// Authorization tests
// --------------------------------------------------

test("P4-C25: MCP disabled blocks execution", () => {
  process.env.MCP_ENABLED = "false";
  process.env.MCP_READ_TOOLS_ENABLED = "false";
  process.env.MCP_WRITE_TOOLS_ENABLED = "false";

  assert.throws(
    () => authorizeZohoTool({
      authContext,
      connection,
      toolName: "ZohoMail_listEmails"
    }),
    /MCP_EXECUTION_DISABLED/
  );
});

test("P4-C26: read-only tool authorized", () => {
  setReadOnlyMode();

  const result = authorizeZohoTool({
    authContext,
    connection,
    toolName: "ZohoMail_listEmails"
  });

  assert.equal(result.tenantId, "tenant-a");
  assert.equal(result.actorId, "employee-a");
  assert.equal(result.product, "mail");
  assert.equal(result.toolName, "ZohoMail_listEmails");
  assert.equal(result.operation, "read");
  assert.equal(result.permission, "zoho:mail:read");
});

test("P4-C27: foreign user connection denied", () => {
  setReadOnlyMode();

  assert.throws(
    () => authorizeZohoTool({
      authContext,
      connection: {
        ...connection,
        actorId: "employee-b"
      },
      toolName: "ZohoMail_listEmails"
    }),
    /ZOHO_CROSS_USER_ACCESS_DENIED/
  );
});

test("P4-C28: missing Mail permission denied", () => {
  setReadOnlyMode();

  assert.throws(
    () => authorizeZohoTool({
      authContext: {
        ...authContext,
        permissions: []
      },
      connection,
      toolName: "ZohoMail_listEmails"
    }),
    /ZOHO_PRODUCT_PERMISSION_DENIED|MCP_TOOL_PERMISSION_DENIED/
  );
});

// --------------------------------------------------
// Additional security tests
// --------------------------------------------------

test("P4-C45: unauthenticated identity denied", () => {
  setReadOnlyMode();

  assert.throws(
    () => authorizeZohoTool({
      authContext: {
        ...authContext,
        authenticated: false
      },
      connection,
      toolName: "ZohoMail_listEmails"
    }),
    /TRUSTED_IDENTITY_REQUIRED/
  );
});

test("P4-C46: write tools cannot be authorized", () => {
  setReadOnlyMode();

  assert.throws(
    () => authorizeZohoTool({
      authContext,
      connection,
      toolName: "ZohoMail_sendEmail"
    }),
    /MCP_TOOL_NOT_ALLOWED|WRITE_TOOLS_DISABLED/
  );
});

test("P4-C47: foreign tenant connection denied", () => {
  setReadOnlyMode();

  assert.throws(
    () => authorizeZohoTool({
      authContext,
      connection: {
        ...connection,
        tenantId: "tenant-b"
      },
      toolName: "ZohoMail_listEmails"
    }),
    /ZOHO_CROSS_TENANT_ACCESS_DENIED/
  );
});
