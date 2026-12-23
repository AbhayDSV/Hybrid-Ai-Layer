
"use strict";

require("dotenv").config({ quiet: true });

const crypto = require("node:crypto");

async function main() {
  const rawUrl = process.env.ZOHO_MCP_URL;

  if (!rawUrl) {
    throw new Error("ZOHO_MCP_URL_MISSING");
  }

  const url = new URL(rawUrl);

  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".zohomcp.com") ||
    !url.pathname.endsWith("/message")
  ) {
    throw new Error("UNEXPECTED_MCP_URL");
  }

  console.log("MCP_DIAGNOSTIC_STARTED");
  console.log("HOST:", url.hostname);

  const request = {
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: {
        name: "hybrid-ai-gateway-diagnostic",
        version: "1.0.0"
      }
    }
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(15000),
      redirect: "manual"
    });

    console.log("HTTP_STATUS:", response.status);
    console.log(
      "CONTENT_TYPE:",
      response.headers.get("content-type")
    );

    console.log(
      "HAS_MCP_SESSION:",
      Boolean(response.headers.get("mcp-session-id"))
    );

    console.log(
      "HAS_AUTH_CHALLENGE:",
      Boolean(response.headers.get("www-authenticate"))
    );

    console.log(
      "HAS_REDIRECT:",
      response.status >= 300 &&
      response.status < 400
    );

    // Do not print body or response headers:
    // they may contain authentication information.
    await response.body?.cancel();

    if (response.ok) {
      console.log("MCP_HTTP_HANDSHAKE_REACHABLE");
    } else if (response.status === 401) {
      console.log("MCP_AUTHENTICATION_REQUIRED");
    } else if (response.status === 403) {
      console.log("MCP_ACCESS_DENIED");
    } else if (response.status === 404) {
      console.log("MCP_ENDPOINT_NOT_FOUND");
    } else if (response.status >= 300 &&
               response.status < 400) {
      console.log("MCP_REDIRECT_OR_LOGIN_REQUIRED");
    } else {
      console.log("MCP_HTTP_RESPONSE_RECEIVED");
    }

  } catch (error) {
    // Print only a safe error category, never URLs.
    console.log("NETWORK_ERROR", {
      name: error.name,
      causeCode: String(
        error.cause?.code || "unknown"
      ).slice(0, 50)
    });
  }
}

main().catch(() => {
  console.error("MCP_DIAGNOSTIC_CONFIGURATION_FAILED");
  process.exitCode = 1;
});


