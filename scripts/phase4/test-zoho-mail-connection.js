
"use strict";

require("dotenv").config({ quiet: true });

const { Client } = require(
  "@modelcontextprotocol/sdk/client/index.js"
);

const {
  StreamableHTTPClientTransport
} = require(
  "@modelcontextprotocol/sdk/client/streamableHttp.js"
);

const READ_ONLY_TOOLS = new Set([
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
    !(
      url.hostname === "zoho.com" ||
      url.hostname.endsWith(".zoho.com") ||
      url.hostname === "zoho.in" ||
      url.hostname.endsWith(".zoho.in") ||
      url.hostname === "zohomcp.com" ||
      url.hostname.endsWith(".zohomcp.com")
    )
  ) {
    throw new Error("UNEXPECTED_ZOHO_MCP_HOST");
  }

  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("SQS_MUST_REMAIN_DISABLED");
  }

  const client = new Client({
    name: "hybrid-ai-gateway-phase4-discovery",
    version: "1.0.0"
  });

  const transport =
    new StreamableHTTPClientTransport(url);

  console.log("Connecting to Zoho MCP...");
  console.log("Host:", url.hostname);

  try {
    await client.connect(transport);

    console.log("PASS P4-C1: MCP connected");

    const names = [];
    let cursor;

    do {
      const result = await client.listTools(
        cursor ? { cursor } : {}
      );

      for (const tool of result.tools) {
        names.push(tool.name);
      }

      cursor = result.nextCursor;
    } while (cursor);

    const uniqueNames = [...new Set(names)];

    console.log(
      "PASS P4-C2: Tool discovery completed"
    );

    console.log(
      "Tools available:",
      uniqueNames.length
    );

    // Print names only. Do not print descriptions,
    // tool arguments, credentials, or email data.
    console.log("DISCOVERED_TOOL_NAMES", uniqueNames);

    const matched = uniqueNames.filter(
      name => READ_ONLY_TOOLS.has(name)
    );

    console.log("READ_ONLY_ALLOWLIST_MATCHES", matched);

    if (!matched.length) {
      console.log(
        "WARNING: No expected Mail tools found"
      );
    }

    console.log(
      "PHASE4_ZOHO_MCP_DISCOVERY_COMPLETE"
    );

  } finally {
    await client.close();
  }
}


main().catch(error => {
  // Never print the full MCP URL, tokens,
  // request headers, or raw error object.
  const message = String(error?.message || "");
  const causeMessage = String(
    error?.cause?.message || ""
  );

  const combined = `${message} ${causeMessage}`;

  const statusMatch = combined.match(
    /\b(400|401|403|404|405|406|415|429|500|502|503)\b/
  );

  const status = Number(
    error?.statusCode ||
    error?.status ||
    statusMatch?.[1] ||
    0
  );

  let category = "UNKNOWN_CONNECTION_ERROR";

  if (status === 401) {
    category = "AUTHENTICATION_REQUIRED";
  } else if (status === 403) {
    category = "AUTHORIZATION_DENIED";
  } else if (status === 404) {
    category = "ENDPOINT_NOT_FOUND";
  } else if (status === 405) {
    category = "HTTP_METHOD_NOT_ALLOWED";
  } else if (status === 406) {
    category = "HTTP_ACCEPT_HEADER_ERROR";
  } else if (status === 415) {
    category = "UNSUPPORTED_CONTENT_TYPE";
  } else if (status === 429) {
    category = "RATE_LIMITED";
  } else if (status >= 500) {
    category = "REMOTE_SERVER_ERROR";
  } else if (/ENOTFOUND|EAI_AGAIN/i.test(combined)) {
    category = "DNS_ERROR";
  } else if (/ECONNREFUSED|ECONNRESET/i.test(combined)) {
    category = "NETWORK_CONNECTION_ERROR";
  } else if (/timeout|abort/i.test(combined)) {
    category = "TIMEOUT";
  } else if (/certificate|tls|ssl/i.test(combined)) {
    category = "TLS_ERROR";
  } else if (/fetch failed/i.test(combined)) {
    category = "FETCH_FAILED";
  }

  console.error("PHASE4_MCP_CONNECTION_DIAGNOSTIC", {
    errorName: error?.name || "Error",
    httpStatus: status || "not available",
    category,
    causeCode: String(error?.cause?.code || "")
      .slice(0, 50) || "not available"
  });

  process.exitCode = 1;
});


