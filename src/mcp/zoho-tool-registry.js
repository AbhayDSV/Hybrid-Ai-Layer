
"use strict";

const TOOL_POLICY = Object.freeze({
  mail: Object.freeze({
    ZohoMail_listEmails: "zoho:mail:read",
    ZohoMail_SearchEmails: "zoho:mail:read",
    ZohoMail_getMessageHeader: "zoho:mail:read",
    ZohoMail_getMailAccounts: "zoho:mail:read",
  }),

  crm: Object.freeze({}),
  desk: Object.freeze({}),
  projects: Object.freeze({})
});

function getToolPolicy(product, toolName) {
  if (
    typeof product !== "string" ||
    typeof toolName !== "string"
  ) {
    throw new Error("MCP_TOOL_INVALID");
  }

  const productTools = TOOL_POLICY[product];

  if (!productTools) {
    throw new Error("MCP_PRODUCT_NOT_ALLOWED");
  }

  const permission = productTools[toolName];

  if (!permission) {
    throw new Error("MCP_TOOL_NOT_ALLOWED");
  }

  return Object.freeze({
    product,
    toolName,
    permission,
    operation: "read"
  });
}

function filterAllowedTools(product, tools) {
  if (!Array.isArray(tools)) {
    throw new Error("MCP_TOOL_LIST_INVALID");
  }

  return tools
    .filter(tool => {
      try {
        getToolPolicy(product, tool?.name);
        return true;
      } catch {
        return false;
      }
    })
    .map(tool => ({
      name: tool.name,
      description: tool.description || "",
      inputSchema: tool.inputSchema
    }));
}

module.exports = {
  getToolPolicy,
  filterAllowedTools
};
