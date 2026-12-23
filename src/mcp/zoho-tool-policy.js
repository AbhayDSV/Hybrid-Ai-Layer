
"use strict";

const {
  validateZohoAccountMapping
} = require("../auth/zoho-account-policy");

const {
  getToolPolicy
} = require("../registry/zoho-tool-registry");

function authorizeZohoTool({
  authContext,
  connection,
  toolName
} = {}) {
  if (!authContext?.authenticated) {
    throw new Error("TRUSTED_IDENTITY_REQUIRED");
  }

  if (!Array.isArray(authContext.permissions)) {
    throw new Error("MCP_PERMISSIONS_REQUIRED");
  }

  const toolPolicy = getToolPolicy(
    connection?.product,
    toolName
  );

  if (toolPolicy.operation !== "read") {
    throw new Error("WRITE_TOOLS_DISABLED");
  }

  const mapping = validateZohoAccountMapping({
    authContext,
    connection
  });

  if (
    !authContext.permissions.includes(
      toolPolicy.permission
    )
  ) {
    throw new Error("MCP_TOOL_PERMISSION_DENIED");
  }

  if (
    process.env.MCP_ENABLED !== "true" ||
    process.env.MCP_READ_TOOLS_ENABLED !== "true" ||
    process.env.MCP_WRITE_TOOLS_ENABLED === "true"
  ) {
    throw new Error("MCP_EXECUTION_DISABLED");
  }

  return Object.freeze({
    tenantId: mapping.tenantId,
    actorId: mapping.actorId,
    connectionId: mapping.connectionId,
    product: mapping.product,
    toolName,
    permission: toolPolicy.permission,
    operation: toolPolicy.operation
  });
}

module.exports = {
  authorizeZohoTool
};
