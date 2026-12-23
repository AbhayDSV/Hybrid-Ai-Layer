
"use strict";

require("dotenv").config({ quiet: true });

const crypto = require("node:crypto");

const {
  Client
} = require("@modelcontextprotocol/sdk/client/index.js");

const {
  StreamableHTTPClientTransport
} = require(
  "@modelcontextprotocol/sdk/client/streamableHttp.js"
);

const {
  UnauthorizedError
} = require(
  "@modelcontextprotocol/sdk/client/auth.js"
);

const MCP_URL = process.env.ZOHO_MCP_URL;

if (!MCP_URL) {
  throw new Error("ZOHO_MCP_URL_MISSING");
}

const endpoint = new URL(MCP_URL);

if (
  endpoint.protocol !== "https:" ||
  !endpoint.hostname.endsWith(".zohomcp.com") ||
  !endpoint.pathname.endsWith("/message")
) {
  throw new Error("UNEXPECTED_ZOHO_MCP_ENDPOINT");
}

// OAuth compatibility test only.
// No persistent token storage.
class DevelopmentOAuthProvider {
  constructor() {
    this.redirectUrl =
      "http://localhost:3002/zoho/oauth/callback";

    this.clientMetadata = {
      client_name: "Hybrid AI Gateway Development",
      redirect_uris: [this.redirectUrl],
      grant_types: [
        "authorization_code",
        "refresh_token"
      ],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    };

    this.registration = undefined;
    this.savedTokens = undefined;
    this.verifier = undefined;
    this.authorizationState = undefined;
    this.authorizationUrl = undefined;
  }

  state() {
    this.authorizationState =
      crypto.randomBytes(32).toString("base64url");

    return this.authorizationState;
  }

  clientInformation() {
    return this.registration;
  }

  saveClientInformation(info) {
    this.registration = info;
  }

  tokens() {
    return this.savedTokens;
  }

  saveTokens(tokens) {
    // This test must never persist actual tokens.
    throw new Error("TOKEN_STORAGE_NOT_ENABLED");
  }

  saveCodeVerifier(verifier) {
    this.verifier = verifier;
  }

  codeVerifier() {
    if (!this.verifier) {
      throw new Error("PKCE_VERIFIER_MISSING");
    }

    return this.verifier;
  }

  redirectToAuthorization(url) {
    this.authorizationUrl = url;

    // Do not print full authorization URLs:
    // they contain OAuth state and other parameters.
    console.log("OAUTH_REDIRECT_PREPARED", {
      authorizationHost: url.hostname,
      hasState: url.searchParams.has("state"),
      hasCodeChallenge:
        url.searchParams.has("code_challenge"),
      responseType:
        url.searchParams.get("response_type")
    });
  }
}

async function main() {
  if (
    process.env.MCP_ENABLED !== "false" ||
    process.env.MCP_READ_TOOLS_ENABLED !== "false" ||
    process.env.MCP_WRITE_TOOLS_ENABLED !== "false"
  ) {
    throw new Error("MCP_EXECUTION_MUST_REMAIN_DISABLED");
  }

  const provider = new DevelopmentOAuthProvider();

  const client = new Client({
    name: "hybrid-ai-gateway-oauth-check",
    version: "1.0.0"
  });

  const transport = new StreamableHTTPClientTransport(
    endpoint,
    {
      authProvider: provider
    }
  );

  console.log("ZOHO_OAUTH_DISCOVERY_STARTED");
  console.log("MCP_HOST:", endpoint.hostname);

  try {
    await client.connect(transport);

    console.log("MCP_CONNECTION_SUCCEEDED");

    // Do not execute or discover Mail tools here.
    // This check only verifies connectivity.

  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      provider.authorizationUrl
    ) {
      if (provider.authorizationUrl) {
        console.log("ZOHO_OAUTH_DISCOVERY_PASSED");
      } else {
        console.log(
          "OAUTH_AUTHORIZATION_REQUIRED_BUT_NO_REDIRECT"
        );
        process.exitCode = 1;
      }

      return;
    }

    const causeCode = String(
      error?.cause?.code || ""
    );

    console.error("ZOHO_OAUTH_DISCOVERY_FAILED", {
      name: error?.name || "Error",
      category:
        /ENOTFOUND|EAI_AGAIN/.test(causeCode)
          ? "DNS_ERROR"
          : /ECONNREFUSED|ECONNRESET/.test(causeCode)
            ? "NETWORK_ERROR"
            : /timeout|abort/i.test(error?.name || "")
              ? "TIMEOUT"
              : "OAUTH_OR_PROTOCOL_ERROR",
      causeCode: causeCode || "none"
    });

    process.exitCode = 1;

  } finally {
    await client.close().catch(() => {});
  }
}

main().catch(error => {
  console.error("OAUTH_PREFLIGHT_FAILED", {
    name: error.name
  });

  process.exitCode = 1;
});

