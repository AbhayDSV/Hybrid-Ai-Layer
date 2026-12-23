	
"use strict";

const express = require("express");
const crypto = require("node:crypto");

const {
  createSafeToolExecutor
} = require("./execution/safe-tool-executor");

const {
  authorizeZohoTool
} = require("./policies/zoho-tool-policy");

const ALLOWED_TOOLS = new Set([
  "ZohoMail_getMailAccounts",
  "ZohoMail_listEmails",
  "ZohoMail_SearchEmails",
  "ZohoMail_getMessageHeader"
]);

function createReadToolRoutes({
  db,
  cognitoAuth,
  connectionStore,
  zohoService
}) {
  const router = express.Router();

  if (
    !db?.collection ||
    typeof cognitoAuth !== "function" ||
    !connectionStore ||
    typeof zohoService?.connectForIdentity !== "function"
  ) {
    throw new Error("MCP_READ_ROUTE_CONFIG_INVALID");
  }

  const auditCollection =
    db.collection("mcp_tool_execution_audit");

  async function audit(entry) {
    await auditCollection.insertOne({
      requestId: crypto.randomUUID(),
      ...entry,
      timestamp: new Date()
    });
  }

  const execute = createSafeToolExecutor({
    connectionStore,
    authorizeTool: authorizeZohoTool,
    connectForIdentity:
      zohoService.connectForIdentity,
    audit
  });

  // Discover the actual input schema without
  // executing a Zoho Mail tool.
  router.get(
    "/tools/mail/schemas",
    cognitoAuth,
    async (req, res) => {
      let client;

      try {
        const identity = req.mcpIdentity;

        if (
          !identity?.authenticated ||
          !identity.permissions?.includes(
            "zoho:mail:read"
          )
        ) {
          return res.status(403).json({
            success: false,
            error: "MCP_PERMISSION_DENIED"
          });
        }

        const connection =
          await connectionStore.getForIdentity(
            identity,
            "mail"
          );

        if (!connection) {
          return res.status(409).json({
            success: false,
            error: "ZOHO_CONNECT_REQUIRED"
          });
        }

        client =
          await zohoService.connectForIdentity(
            identity,
            connection
          );

        const response = await client.listTools();

        const tools = (response.tools || [])
          .filter(tool =>
            ALLOWED_TOOLS.has(tool.name)
          )
          .map(tool => ({
            name: tool.name,
            inputSchema: tool.inputSchema
          }));

          const accountTools = (response.tools || [])
  .filter(tool =>
    /account/i.test(tool.name)
  )
  .map(tool => ({
    name: tool.name,
    description: tool.description
  }));

console.log(
  "ZOHO_MAIL_ACCOUNT_TOOLS",
  accountTools.map(tool => tool.name)
);

       return res.json({
  success: true,
  product: "mail",
  accountTools, // Add this
  tools
});

      } catch {
        return res.status(500).json({
          success: false,
          error: "MCP_SCHEMA_DISCOVERY_FAILED"
        });
      } finally {
        await client?.close?.().catch(() => {});
      }
    }
  );

  // Execute only explicitly permitted Mail read tools.
  router.post(
    "/tools/mail/read",
    cognitoAuth,
    express.json({ limit: "16kb" }),
    async (req, res) => {
      const identity = req.mcpIdentity;
      const { toolName, args = {} } =
        req.body || {};

      if (
        !identity?.authenticated ||
        !identity.permissions?.includes(
          "zoho:mail:read"
        )
      ) {
        return res.status(403).json({
          success: false,
          error: "MCP_PERMISSION_DENIED"
        });
      }

      if (!ALLOWED_TOOLS.has(toolName)) {
        return res.status(403).json({
          success: false,
          error: "MCP_TOOL_NOT_ALLOWED"
        });
      }

      if (
        !args ||
        typeof args !== "object" ||
        Array.isArray(args)
      ) {
        return res.status(400).json({
          success: false,
          error: "MCP_ARGUMENTS_INVALID"
        });
      }

      try {
        const result = await execute({
          identity,
          product: "mail",
          toolName,
          args
        });

        if (result?.isError === true) {
          return res.status(502).json({
            success: false,
            error: "MCP_TOOL_EXECUTION_FAILED"
          });
        }

        res.set("Cache-Control", "no-store");

        // Do not return duplicate raw MCP text and verbose account metadata.
        let payload = result?.structuredContent;
        if (!payload) {
          const raw = result?.content?.find(item => item.type === "text")?.text;
          try { payload = JSON.parse(raw); }
          catch { return res.status(502).json({ success: false, error: "MCP_RESULT_INVALID" }); }
        }
        if (payload?.data?.status?.code !== 200 || !payload?.data?.data) {
          return res.status(502).json({ success: false, error: "MCP_RESULT_INVALID" });
        }
        const records = payload.data.data;
        if ((toolName === "ZohoMail_getMailAccounts" || toolName === "ZohoMail_listEmails" || toolName === "ZohoMail_SearchEmails") && !Array.isArray(records)) {
          return res.status(502).json({ success: false, error: "MCP_RESULT_INVALID" });
        }
        const data = toolName === "ZohoMail_getMailAccounts"
          ? records.map(item => ({
              accountId: String(item.accountId),
              primaryEmailAddress: item.primaryEmailAddress,
              isDefaultAccount: Boolean(item.isDefaultAccount)
            }))
          : toolName === "ZohoMail_listEmails" || toolName === "ZohoMail_SearchEmails"
            ? records.map(item => ({
                subject: item.subject,
                messageId: item.messageId,
                folderId: item.folderId,
                fromAddress: item.fromAddress,
                receivedTime: item.receivedTime
              }))
            : (typeof records === "object" && !Array.isArray(records)
              ? { headers: records.headers || records.header || [] }
              : records);
        return res.json({ success: true, product: "mail", toolName, data });

      } catch (error) {
        const code = String(error?.message || "");

        const denied = [
          "MCP_SAFE_MODE_REQUIRED",
          "MCP_TOOL_NOT_ALLOWED",
          "MCP_PERMISSION_DENIED",
          "WRITE_TOOLS_DISABLED"
        ].includes(code);

        return res.status(denied ? 403 : 500).json({
          success: false,
          error: denied
            ? "MCP_EXECUTION_DENIED"
            : "MCP_EXECUTION_FAILED"
        });
      }
    }
  );

  return router;
}

module.exports = {
  createReadToolRoutes
};

