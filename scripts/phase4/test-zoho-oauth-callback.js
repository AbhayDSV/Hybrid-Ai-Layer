
"use strict";

require("dotenv").config({ quiet: true });

const http = require("node:http");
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

// ---------------------------------------------
// Configuration
// ---------------------------------------------

const PORT = 3002;
const HOST = "127.0.0.1";

const CALLBACK =
  `http://localhost:${PORT}/zoho/oauth/callback`;

const FLOW_TTL_MS = 5 * 60 * 1000;

const SHOW_LOCAL_ERROR =
  process.env.ZOHO_OAUTH_SHOW_ERROR === "1";

const rawUrl = process.env.ZOHO_MCP_URL;

if (!rawUrl) {
  throw new Error("ZOHO_MCP_URL_NOT_CONFIGURED");
}

const endpoint = new URL(rawUrl);

if (
  endpoint.protocol !== "https:" ||
  !endpoint.hostname.endsWith(".zohomcp.com") ||
  !endpoint.pathname.endsWith("/message")
) {
  throw new Error("INVALID_ZOHO_MCP_ENDPOINT");
}

for (const flag of [
  "MCP_ENABLED",
  "MCP_READ_TOOLS_ENABLED",
  "MCP_WRITE_TOOLS_ENABLED"
]) {
  if (process.env[flag] !== "false") {
    throw new Error(
      `MCP_TOOLS_MUST_REMAIN_DISABLED: ${flag}`
    );
  }
}

// ---------------------------------------------
// Local OAuth provider
// ---------------------------------------------

class LocalOAuthProvider {
  constructor() {
    this.redirectUrl = CALLBACK;

    this.clientMetadata = {
  client_name: "Hybrid AI Gateway Local OAuth Test",
  redirect_uris: [CALLBACK],
  grant_types: [
    "authorization_code",
    "refresh_token"
  ],
  response_types: ["code"],
  token_endpoint_auth_method: "none",

  scope: [
    "ZohoMCP.tool.execute",
    "zohomail.accounts.read",
    "zohomail.messages.read",
    "zohomail.folders.read",
    "zohomail.tags.read"
  ].join(" ")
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
    // Development only.
    // Do not write tokens to disk or logs.
    this.savedTokens = tokens;
  }

  saveCodeVerifier(value) {
    this.verifier = value;
  }

  codeVerifier() {
    if (!this.verifier) {
      throw new Error("PKCE_VERIFIER_MISSING");
    }

    return this.verifier;
  }

  redirectToAuthorization(url) {
    this.authorizationUrl = url;
  }
}

const provider = new LocalOAuthProvider();

let transport;
let flowStatus = "idle";
let flowStartedAt = 0;

// ---------------------------------------------
// Utilities
// ---------------------------------------------

function respond(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });

  res.end(message);
}

function makeClient() {
  return new Client({
    name: "hybrid-ai-gateway-local-oauth",
    version: "1.0.0"
  });
}

function stateMatches(actual, expected) {
  if (
    typeof actual !== "string" ||
    typeof expected !== "string"
  ) {
    return false;
  }

  const a = Buffer.from(actual);
  const b = Buffer.from(expected);

  return (
    a.length === b.length &&
    crypto.timingSafeEqual(a, b)
  );
}

function classifyDescription(value) {
  const text = String(value || "").toLowerCase();

  if (!text) return "NONE";

  if (/authentication|authenticate|credentials/.test(text)) {
    return "AUTHENTICATION";
  }

  if (/resource|audience/.test(text)) {
    return "RESOURCE_OR_AUDIENCE";
  }

  if (/redirect|callback/.test(text)) {
    return "REDIRECT_URI";
  }

  if (/client|registration/.test(text)) {
    return "CLIENT_REGISTRATION";
  }

  if (/verifier|pkce|challenge/.test(text)) {
    return "PKCE";
  }

  if (/code|grant/.test(text)) {
    return "AUTHORIZATION_CODE";
  }

  if (/scope/.test(text)) {
    return "SCOPE";
  }

  if (/missing|required|unsupported|parameter/.test(text)) {
    return "REQUEST_PARAMETER";
  }

  return "OTHER_DESCRIPTION";
}

// ---------------------------------------------
// Safe HTTP diagnostics
// ---------------------------------------------

async function diagnosticFetch(input, init) {
  const requestUrl =
    input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.toString()
        : String(input);

  const requestUrlObject = new URL(requestUrl);

  const host = requestUrlObject.hostname;

  const isZohoHost =
    host === "mcp.zoho.com" ||
    host.endsWith(".zoho.com") ||
    host.endsWith(".zoho.in");

  const isTokenRequest =
    requestUrlObject.protocol === "https:" &&
    isZohoHost &&
    /token/i.test(requestUrlObject.pathname);

  let params = null;

  if (isTokenRequest) {
    const body = init?.body;

    if (body instanceof URLSearchParams) {
      params = body;
    } else if (typeof body === "string") {
      params = new URLSearchParams(body);
    }

    const tokenResource =
      params?.get("resource") || null;

    const authorizationResource =
      provider.authorizationUrl
        ?.searchParams.get("resource") || null;

    const registration =
      provider.registration || {};

    console.log("ZOHO_CLIENT_AUTH_CHECK", {
      requestedMethod:
        provider.clientMetadata
          .token_endpoint_auth_method,

      registeredMethod:
        registration.token_endpoint_auth_method ??
        "not_specified",

      clientSecretIssued:
        Boolean(registration.client_secret),

      redirectRegistered:
        Array.isArray(registration.redirect_uris)
          ? registration.redirect_uris.includes(CALLBACK)
          : "not_returned"
    });

    console.log("ZOHO_TOKEN_REQUEST_SHAPE", {
      host,
      method: init?.method || "POST",
      parameterNames: params
        ? [...new Set(params.keys())].sort()
        : [],
      hasAuthorizationHeader: Boolean(
        new Headers(init?.headers)
          .get("authorization")
      )
    });

    console.log("ZOHO_RESOURCE_DIAGNOSTIC", {
      authorizationResourcePresent:
        Boolean(authorizationResource),

      tokenResourcePresent:
        Boolean(tokenResource),

      resourcesMatch:
        authorizationResource === tokenResource,

      tokenResourceUsesHttps:
        tokenResource?.startsWith("https://") === true,

      tokenResourceMatchesMcpHost: (() => {
        if (!tokenResource) return false;

        try {
          return (
            new URL(tokenResource).hostname ===
            endpoint.hostname
          );
        } catch {
          return false;
        }
      })()
    });
  }

  // Execute the original request unchanged.
  const response = await fetch(input, init);

  if (isTokenRequest) {
    let oauthError = "unavailable";
    let descriptionCategory = "not_applicable";

    if (!response.ok) {
      descriptionCategory = "NON_JSON_RESPONSE";

      try {
        const result =
          await response.clone().json();

        const allowedErrors = new Set([
          "invalid_request",
          "invalid_client",
          "invalid_grant",
          "unauthorized_client",
          "unsupported_grant_type",
          "invalid_scope",
          "invalid_redirect_uri"
        ]);

        if (allowedErrors.has(result?.error)) {
          oauthError = result.error;
        }

        const description = String(
          result?.error_description || ""
        );

        descriptionCategory =
          classifyDescription(description);

        console.log("ZOHO_TOKEN_ERROR_DETAILS", {
          descriptionPresent:
            Boolean(description),

          descriptionLength:
            description.length,

          descriptionCategory,

          mentionsAuthentication:
            /authentication|authenticate|credentials/i
              .test(description),

          mentionsClient:
            /client/i.test(description),

          mentionsRequired:
            /required|missing/i.test(description)
        });

        // Explicit opt-in, local-only diagnostic.
        // Do not share the raw value.
        if (SHOW_LOCAL_ERROR && description) {
          console.error(
            "LOCAL_ZOHO_ERROR_DESCRIPTION:",
            description
          );
        }

      } catch {
        // Never log the complete token response.
      }
    }

    console.log("ZOHO_TOKEN_HTTP_DIAGNOSTIC", {
      status: response.status,
      oauthError,
      descriptionCategory
    });
  }

  return response;
}

// ---------------------------------------------
// Start authorization
// ---------------------------------------------

async function startAuthorization(res) {
  if (
    flowStatus === "awaiting_callback" &&
    provider.authorizationUrl
  ) {
    if (
      Date.now() - flowStartedAt > FLOW_TTL_MS
    ) {
      flowStatus = "failed";

      return respond(
        res,
        410,
        "OAuth attempt expired. Restart the test."
      );
    }

    console.log(
      "ZOHO_OAUTH_PENDING_REDIRECT_REUSED"
    );

    res.writeHead(302, {
      Location:
        provider.authorizationUrl.toString(),

      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    });

    return res.end();
  }

  if (flowStatus !== "idle") {
    return respond(
      res,
      409,
      "OAuth attempt already processed. Restart test."
    );
  }

  flowStatus = "starting";
  flowStartedAt = Date.now();

  const client = makeClient();

  transport = new StreamableHTTPClientTransport(
    endpoint,
    {
      authProvider: provider,
      fetch: diagnosticFetch
    }
  );

  try {
    await client.connect(transport);

    flowStatus = "unexpectedly_connected";

    console.log(
      "MCP_CONNECTED_WITHOUT_OAUTH"
    );

    return respond(
      res,
      409,
      "MCP connected without an OAuth challenge."
    );

  } catch (error) {
    if (
      !(error instanceof UnauthorizedError) ||
      !provider.authorizationUrl
    ) {
      flowStatus = "failed";

      console.error(
        "ZOHO_OAUTH_START_FAILED",
        { name: error?.name || "Error" }
      );

      return respond(
        res,
        502,
        "OAuth initiation failed."
      );
    }

    flowStatus = "awaiting_callback";

    const authorizationScopes = (
  provider.authorizationUrl?.searchParams.get("scope") || ""
).split(/\s+/).filter(Boolean);

console.log("ZOHO_AUTH_SCOPE_CHECK", {
  scopePresent: authorizationScopes.length > 0,
  scopeCount: authorizationScopes.length,
  hasMcpExecuteScope:
    authorizationScopes.includes("ZohoMCP.tool.execute"),
  hasMailReadScope:
    authorizationScopes.includes("zohomail.messages.read")
});

    console.log(
      "ZOHO_OAUTH_REDIRECT_READY",
      {
        host: provider.authorizationUrl.hostname,
        stateGenerated:
          Boolean(provider.authorizationState),
        pkcePresent:
          Boolean(provider.verifier),
        clientRegistered:
          Boolean(provider.registration?.client_id)
      }
    );

    res.writeHead(302, {
      Location:
        provider.authorizationUrl.toString(),

      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    });

    return res.end();

  } finally {
    await client.close().catch(() => {});
  }
}

// ---------------------------------------------
// OAuth callback
// ---------------------------------------------

async function completeAuthorization(url, res) {
  if (flowStatus !== "awaiting_callback") {
    return respond(
      res,
      400,
      "No pending OAuth authorization."
    );
  }

  flowStatus = "completing";

  if (
    Date.now() - flowStartedAt > FLOW_TTL_MS
  ) {
    flowStatus = "failed";

    return respond(
      res,
      410,
      "OAuth authorization expired."
    );
  }

  const params = url.searchParams;

  if (
    !stateMatches(
      params.get("state"),
      provider.authorizationState
    )
  ) {
    flowStatus = "failed";

    console.error(
      "ZOHO_OAUTH_STATE_MISMATCH"
    );

    return respond(
      res,
      403,
      "OAuth state mismatch."
    );
  }

  if (
    params.has("error") ||
    !params.has("code")
  ) {
    flowStatus = "failed";

    return respond(
      res,
      400,
      "Zoho authorization was not completed."
    );
  }

  console.log(
    "ZOHO_OAUTH_CALLBACK_RECEIVED"
  );

  console.log(
    "ZOHO_OAUTH_STATE_VERIFIED"
  );

  try {
    // Preserve SDK-managed PKCE and resource checks.
    await transport.finishAuth(params);

    console.log(
      "ZOHO_OAUTH_TOKEN_EXCHANGE_PASSED",
      {
        tokenStoredInMemory:
          Boolean(provider.savedTokens?.access_token)
      }
    );

    if (!provider.savedTokens?.access_token) {
      throw new Error(
        "OAUTH_ACCESS_TOKEN_NOT_RECEIVED"
      );
    }

    const authenticatedTransport =
      new StreamableHTTPClientTransport(
        endpoint,
        {
          authProvider: provider,
          fetch: diagnosticFetch
        }
      );

    const client = makeClient();

    try {
      await client.connect(
        authenticatedTransport
      );

      console.log(
        "ZOHO_MCP_RECONNECTION_PASSED"
      );

      // Metadata only; no Mail tools executed.
      const result = await client.listTools();

      console.log(
        "ZOHO_MCP_TOOL_DISCOVERY",
        {
          toolCount:
            Array.isArray(result.tools)
              ? result.tools.length
              : 0,

          hasMorePages:
            Boolean(result.nextCursor)
        }
      );

      flowStatus = "complete";

      return respond(
        res,
        200,
        "Zoho MCP OAuth successful.\n" +
        "Authenticated MCP connection established.\n" +
        "No email tools were executed.\n" +
        "You can close this browser tab."
      );

    } finally {
      await client.close().catch(() => {});
    }

  } catch (error) {
    flowStatus = "failed";

    console.error(
      "ZOHO_OAUTH_COMPLETION_FAILED",
      {
        name:
          error?.name || "Error",

        stage:
          provider.savedTokens
            ? "MCP_RECONNECTION_OR_DISCOVERY"
            : "TOKEN_EXCHANGE",

        clientRegistered:
          Boolean(provider.registration?.client_id),

        pkcePresent:
          Boolean(provider.verifier),

        tokenReceived:
          Boolean(provider.savedTokens?.access_token)
      }
    );

    return respond(
      res,
      502,
      "OAuth completion failed.\n" +
      "Check terminal diagnostics."
    );
  }
}

// ---------------------------------------------
// Local HTTP server
// ---------------------------------------------

const server = http.createServer(
  async (req, res) => {
    try {
      if (
        req.headers.host !==
        `localhost:${PORT}`
      ) {
        return respond(
          res,
          400,
          "Invalid host."
        );
      }

      if (req.method !== "GET") {
        return respond(
          res,
          405,
          "Method not allowed."
        );
      }

      const url = new URL(
        req.url,
        `http://localhost:${PORT}`
      );

      if (url.pathname === "/start") {
        return await startAuthorization(res);
      }

      if (
        url.pathname ===
        "/zoho/oauth/callback"
      ) {
        return await completeAuthorization(
          url,
          res
        );
      }

      return respond(
        res,
        200,
        "Zoho MCP OAuth development test.\n" +
        "Open http://localhost:3002/start"
      );

    } catch (error) {
      console.error(
        "ZOHO_OAUTH_TEST_FAILED",
        {
          name:
            error?.name || "Error"
        }
      );

      if (!res.headersSent) {
        return respond(
          res,
          500,
          "OAuth test failed."
        );
      }
    }
  }
);

server.on("error", error => {
  console.error(
    "ZOHO_OAUTH_SERVER_ERROR",
    {
      name:
        error?.name || "Error",

      code:
        String(error?.code || "unknown")
    }
  );

  process.exitCode = 1;
});

server.listen(
  PORT,
  HOST,
  () => {
    console.log(
      "ZOHO_OAUTH_TEST_READY"
    );

    console.log(
      "Open http://localhost:3002/start"
    );

    console.log(
      "No MCP tools will be executed"
    );
  }
);
