
"use strict";

require("dotenv").config({ quiet: true });

const { Client } = require(
  "@modelcontextprotocol/sdk/client/index.js"
);

const { StdioClientTransport } = require(
  "@modelcontextprotocol/sdk/client/stdio.js"
);

const EXPECTED_TOOLS = new Set([
  "listEmails",
  "SearchEmails",
  "getMessageHeader"
]);

async function main() {
  const rawUrl = process.env.ZOHO_MCP_URL;

  if (!rawUrl) {
    throw new Error("ZOHO_MCP_URL_NOT_CONFIGURED");
  }

  const url = new URL(rawUrl);

  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".zohomcp.com") ||
    !url.pathname.endsWith("/message")
  ) {
    throw new Error("INVALID_ZOHO_MCP_ENDPOINT");
  }

  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("SQS_MUST_REMAIN_DISABLED");
  }

  console.log("PHASE4_OAUTH_PREFLIGHT", {
    host: url.hostname,
    operation: "connect_and_list_tools",
    executeTools: false
  });

  const client = new Client({
    name: "hybrid-ai-gateway-mail-dev",
    version: "1.0.0"
  });

  // Start Zoho's recommended MCP bridge.
  // It can initiate interactive browser authorization.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      require.resolve("mcp-remote/dist/proxy.js"),
      rawUrl,
      "--transport",
      "http-only"
    ],
    stderr: "pipe"
  });

  try {
    console.log(
      "Connecting to Zoho MCP through mcp-remote..."
    );

    console.log(
      "Complete Zoho authorization if your browser opens."
    );

    await client.connect(transport);

    console.log("PASS P4-C1: MCP OAuth connection");

    const tools = [];
    const visitedCursors = new Set();
    let cursor;

    do {
      const result = await client.listTools(
        cursor ? { cursor } : {}
      );

      tools.push(...result.tools);

      cursor = result.nextCursor;

      if (cursor) {
        if (visitedCursors.has(cursor)) {
          throw new Error("REPEATED_MCP_CURSOR");
        }
        visitedCursors.add(cursor);
      }
    } while (cursor);

    console.log(
      "PASS P4-C2: Tool discovery completed"
    );

    const names = [
      ...new Set(tools.map(tool => tool.name))
    ];

    console.log("TOOL_COUNT:", names.length);

    // Names only. No tool execution or mail content.
    console.log(
      "AVAILABLE_READ_ONLY_TOOLS:",
      names.filter(name => EXPECTED_TOOLS.has(name))
    );

    console.log(
      "PHASE4_ZOHO_MAIL_OAUTH_CONNECTION_PASSED"
    );

  } finally {
    await client.close();
  }
}

main().catch(error => {
  // Never print raw remote errors or credential URLs.
  console.error("PHASE4_OAUTH_CONNECTION_FAILED", {
    name: error.name,
    code: String(error.code || "").slice(0, 40)
  });

  process.exitCode = 1;
});

