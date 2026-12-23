
"use strict";

require("dotenv").config({ quiet: true });

const { Client } = require(
  "@modelcontextprotocol/sdk/client/index.js"
);

const { StdioClientTransport } = require(
  "@modelcontextprotocol/sdk/client/stdio.js"
);

async function main() {
  const url = process.env.ZOHO_MCP_URL;

  if (!url) {
    throw new Error("ZOHO_MCP_URL_NOT_CONFIGURED");
  }

  for (const flag of [
    "MCP_ENABLED",
    "MCP_READ_TOOLS_ENABLED",
    "MCP_WRITE_TOOLS_ENABLED"
  ]) {
    if (process.env[flag] !== "false") {
      throw new Error("MCP_FEATURE_FLAGS_MUST_BE_DISABLED");
    }
  }

  const transport = new StdioClientTransport({
    command: "npx",
    args: [
      "--yes",
      "mcp-remote",
      url,
      "--transport",
      "http-only"
    ],
    stderr: "pipe"
  });

  const client = new Client({
    name: "hybrid-ai-gateway-tool-discovery",
    version: "1.0.0"
  });

  try {
    await client.connect(transport);

    console.log("ZOHO_MCP_CONNECTION_PASSED");

    let cursor;
    let total = 0;
    let pages = 0;
    const names = [];

    do {
      const result = await client.listTools(
        cursor ? { cursor } : undefined
      );

      pages += 1;

      for (const tool of result.tools || []) {
        total += 1;
        names.push(tool.name);
      }

      cursor = result.nextCursor;

      if (pages >= 20) {
        throw new Error("TOOL_PAGINATION_LIMIT_REACHED");
      }
    } while (cursor);

    console.log("ZOHO_MCP_TOOL_DISCOVERY_PASSED", {
      toolCount: total,
      pages,
      toolNames: names
    });

    console.log("NO_TOOLS_EXECUTED");
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch(error => {
  console.error("ZOHO_MCP_TEST_FAILED", {
    name: error?.name || "Error"
  });

  process.exitCode = 1;
});

