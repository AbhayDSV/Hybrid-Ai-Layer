
"use strict";

function createSafeToolExecutor({
  connectionStore,
  authorizeTool,
  connectForIdentity,
  audit
} = {}) {
  if (
    typeof connectionStore?.getForIdentity !== "function" ||
    typeof authorizeTool !== "function" ||
    typeof connectForIdentity !== "function" ||
    typeof audit !== "function"
  ) {
    throw new Error("EXECUTOR_CONFIG_REQUIRED");
  }

  return async function execute({
    identity,
    product,
    toolName,
    args = {}
  } = {}) {
    if (!identity?.authenticated) {
      throw new Error("TRUSTED_IDENTITY_REQUIRED");
    }

    if (
      process.env.MCP_ENABLED !== "true" ||
      process.env.MCP_READ_TOOLS_ENABLED !== "true" ||
      process.env.MCP_WRITE_TOOLS_ENABLED === "true"
    ) {
      throw new Error("MCP_SAFE_MODE_REQUIRED");
    }

    if (
      typeof product !== "string" ||
      typeof toolName !== "string"
    ) {
      throw new Error("MCP_TOOL_INVALID");
    }

    if (
      args === null ||
      Array.isArray(args) ||
      typeof args !== "object"
    ) {
      throw new Error("MCP_ARGUMENTS_INVALID");
    }

    const connection =
      await connectionStore.getForIdentity(
        identity,
        product
      );

    if (!connection) {
      throw new Error("ZOHO_CONNECT_REQUIRED");
    }

    const decision = authorizeTool({
      authContext: identity,
      connection,
      toolName
    });

   if (decision.operation !== "read") {
  throw new Error("WRITE_TOOLS_DISABLED");
}

if (
  decision.toolName !== toolName ||
  decision.product !== product
) {
  throw new Error("MCP_TOOL_AUTHORIZATION_MISMATCH");
}

    let client;
    const started = Date.now();

    try {
      // Must use the employee's own authorized
      // Zoho connection and OAuth credentials.
      client = await connectForIdentity(
        identity,
        connection
      );

      if (
        typeof client?.listTools !== "function" ||
        typeof client?.callTool !== "function"
      ) {
        throw new Error("MCP_CLIENT_INVALID");
      }

      const available = await client.listTools();

      if (
        !available.tools?.some(
          tool => tool.name === toolName
        )
      ) {
        throw new Error("TOOL_NOT_ADVERTISED");
      }

      // Mailbox identifiers are untrusted request inputs. Resolve owned accounts
      // using this employee's OAuth session before executing mailbox operations.
      if (product === "mail" && toolName !== "ZohoMail_getMailAccounts") {
        const accountId = args?.path_variables?.accountId;
        if (typeof accountId !== "string" || !/^[0-9]+$/.test(accountId)) {
          throw new Error("MCP_ACCOUNT_ID_INVALID");
        }
        const accountResult = await client.callTool({
          name: "ZohoMail_getMailAccounts", arguments: {}
        });
        if (accountResult?.isError) throw new Error("MCP_ACCOUNT_CHECK_FAILED");
        let accountPayload = accountResult?.structuredContent;
        if (!accountPayload) {
          const contentText = accountResult?.content?.find(x => x.type === "text")?.text;
          try { accountPayload = JSON.parse(contentText); }
          catch { throw new Error("MCP_ACCOUNT_CHECK_FAILED"); }
        }
        const owned = accountPayload?.data?.data;
        if (!Array.isArray(owned)) throw new Error("MCP_ACCOUNT_CHECK_FAILED");
        if (!owned.some(account =>
          String(account?.accountId) === accountId &&
          account.enabled === true && account.mailboxStatus === "enabled"
        )) throw new Error("MCP_ACCOUNT_OWNERSHIP_DENIED");
      }
      const result = await client.callTool({
        name: toolName,
        arguments: args
      });

    if (result?.isError === true) {
  throw new Error("MCP_TOOL_RETURNED_ERROR");
}

await audit({
  tenantId: identity.tenantId,
  actorId: identity.actorId,
  product,
  toolName,
  outcome: "success",
  latencyMs: Date.now() - started
});

return result;


    } catch (error) {
      await audit({
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        product,
        toolName,
        outcome: "failure",
        errorCode: String(
          error?.code || error?.name || "MCP_EXECUTION_FAILED"
        ),
        latencyMs: Date.now() - started
      }).catch(() => {
        console.error("MCP_AUDIT_WRITE_FAILED");
      });

      throw error;

    } finally {
      try {
        await client?.close?.();
      } catch {
        console.error("MCP_CLIENT_CLOSE_FAILED");
      }
    }
  };
}

module.exports = {
  createSafeToolExecutor
};
