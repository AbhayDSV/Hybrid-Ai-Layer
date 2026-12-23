
"use strict";

require("dotenv").config({ quiet: true });

const http = require("node:http");
const crypto = require("node:crypto");

const {
  CognitoJwtVerifier
} = require("aws-jwt-verify");

// --------------------------------------------
// Configuration
// --------------------------------------------

const required = [
  "COGNITO_USER_POOL_ID",
  "COGNITO_CLIENT_ID",
  "COGNITO_DOMAIN",
  "COGNITO_REDIRECT_URI"
];

for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`MISSING_CONFIGURATION: ${key}`);
  }
}

const HOST = "localhost";
const PORT = 3000;

const GATEWAY_BASE_URL =
  "http://127.0.0.1:3001";

const GATEWAY_IDENTITY_URL =
  `${GATEWAY_BASE_URL}/api/mcp/me`;

const ZOHO_CONNECTION_URL =
  `${GATEWAY_BASE_URL}/api/mcp/connections/mail`;

const clientId = process.env.COGNITO_CLIENT_ID;
const poolId = process.env.COGNITO_USER_POOL_ID;
const redirectUri = process.env.COGNITO_REDIRECT_URI;

const domain = new URL(process.env.COGNITO_DOMAIN);

if (domain.protocol !== "https:") {
  throw new Error("COGNITO_DOMAIN_MUST_USE_HTTPS");
}

if (!/^ap-south-1_[A-Za-z0-9]+$/.test(poolId)) {
  throw new Error("UNEXPECTED_COGNITO_POOL_ID");
}

if (
  redirectUri !==
  "http://localhost:3000/auth/callback"
) {
  throw new Error("UNEXPECTED_DEVELOPMENT_CALLBACK");
}

const verifier = CognitoJwtVerifier.create({
  userPoolId: poolId,
  tokenUse: "access",
  clientId
});

const pending = new Map();

// --------------------------------------------
// Helpers
// --------------------------------------------

function logStage(stage, details) {
  if (details) {
    console.log("P4_OAUTH_STAGE", stage, details);
  } else {
    console.log("P4_OAUTH_STAGE", stage);
  }
}

function randomValue() {
  return crypto
    .randomBytes(32)
    .toString("base64url");
}

function challenge(value) {
  return crypto
    .createHash("sha256")
    .update(value)
    .digest("base64url");
}

function reply(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });

  res.end(message);
}

function classifyError(error) {
  const causeCode = String(
    error?.cause?.code || ""
  );

  const name = String(error?.name || "Error");
  const message = String(error?.message || "");

  let category = "UNEXPECTED_ERROR";

  if (
    causeCode === "ECONNREFUSED" ||
    causeCode === "ECONNRESET"
  ) {
    category = "SERVICE_CONNECTION_FAILED";
  } else if (
    causeCode === "ENOTFOUND" ||
    causeCode === "EAI_AGAIN"
  ) {
    category = "DNS_ERROR";
  } else if (
    name === "TimeoutError" ||
    name === "AbortError"
  ) {
    category = "REQUEST_TIMEOUT";
  } else if (
    /certificate|tls|ssl/i.test(message)
  ) {
    category = "TLS_ERROR";
  } else if (
    /fetch failed/i.test(message)
  ) {
    category = "FETCH_FAILED";
  } else if (
    /jwt|token|claim|signature/i.test(name)
  ) {
    category = "JWT_VERIFICATION_FAILED";
  }

  return {
    name,
    category,
    causeCode: causeCode || "none"
  };
}

async function fetchWithDiagnostics(
  url,
  options,
  service
) {
  try {
    return await fetch(url, options);
  } catch (error) {
    console.error("P4_NETWORK_DIAGNOSTIC", {
      service,
      ...classifyError(error)
    });

    throw error;
  }
}

function authenticatedHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`
  };
}

// --------------------------------------------
// Cognito login server
// --------------------------------------------

const server = http.createServer(async (req, res) => {
  let stage = "REQUEST_RECEIVED";

  try {
    if (req.headers.host !== `${HOST}:${PORT}`) {
      return reply(res, 400, "Invalid host");
    }

    if (req.method !== "GET") {
      return reply(res, 405, "Method not allowed");
    }

    const url = new URL(
      req.url,
      `http://${HOST}:${PORT}`
    );

    // ----------------------------------------
    // Start Cognito login
    // ----------------------------------------

    if (url.pathname === "/login") {
      stage = "LOGIN_START";
      logStage(stage);

      const state = randomValue();
      const codeVerifier = randomValue();

      for (const [key, value] of pending) {
        if (
          Date.now() - value.createdAt > 300000
        ) {
          pending.delete(key);
        }
      }

      pending.set(state, {
        codeVerifier,
        createdAt: Date.now()
      });

      const authorize = new URL(
        "/oauth2/authorize",
        domain
      );

      authorize.searchParams.set(
        "response_type",
        "code"
      );

      authorize.searchParams.set(
        "client_id",
        clientId
      );

      authorize.searchParams.set(
        "redirect_uri",
        redirectUri
      );

      authorize.searchParams.set(
        "scope",
        "openid email"
      );

      authorize.searchParams.set(
        "state",
        state
      );

      authorize.searchParams.set(
        "code_challenge",
        challenge(codeVerifier)
      );

      authorize.searchParams.set(
        "code_challenge_method",
        "S256"
      );

      authorize.searchParams.set(
        "prompt",
        "login"
      );

      stage = "COGNITO_REDIRECT";
      logStage(stage);

      res.writeHead(302, {
        Location: authorize.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer"
      });

      return res.end();
    }

    // ----------------------------------------
    // Cognito OAuth callback
    // ----------------------------------------

    if (url.pathname === "/auth/callback") {
      stage = "CALLBACK_RECEIVED";
      logStage(stage);

      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");

      const attempt = pending.get(state);

      // Consume state once to prevent replay.
      pending.delete(state);

      if (
        !attempt ||
        Date.now() - attempt.createdAt > 300000
      ) {
        return reply(
          res,
          400,
          "Invalid or expired OAuth state"
        );
      }

      if (url.searchParams.has("error")) {
        logStage("COGNITO_AUTHORIZATION_DENIED");

        return reply(
          res,
          401,
          "Cognito authorization was denied"
        );
      }

      if (!code) {
        return reply(
          res,
          400,
          "Authorization code missing"
        );
      }

      // ----------------------------------------
      // Step 1: Get Cognito access token
      // ----------------------------------------

      stage = "TOKEN_EXCHANGE_START";
      logStage(stage);

      const tokenUrl = new URL(
        "/oauth2/token",
        domain
      );

      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: attempt.codeVerifier
      });

      const tokenResponse =
        await fetchWithDiagnostics(
          tokenUrl,
          {
            method: "POST",
            headers: {
              "Content-Type":
                "application/x-www-form-urlencoded"
            },
            body,
            signal: AbortSignal.timeout(15000)
          },
          "COGNITO_TOKEN_ENDPOINT"
        );

      if (!tokenResponse.ok) {
        console.error("TOKEN_EXCHANGE_FAILED", {
          httpStatus: tokenResponse.status
        });

        return reply(
          res,
          401,
          "Cognito token exchange failed"
        );
      }

      stage = "TOKEN_RESPONSE_PARSE";
      logStage(stage);

      const tokens = await tokenResponse.json();
console.log("COGNITO_ACCESS_TOKEN:", tokens.access_token);
      if (
        typeof tokens.access_token !== "string" ||
        !tokens.access_token
      ) {
        throw new Error(
          "COGNITO_ACCESS_TOKEN_MISSING"
        );
      }

      logStage("TOKEN_EXCHANGE_SUCCESS");

      // ----------------------------------------
      // Step 2: Verify access token
      // ----------------------------------------

      stage = "JWT_VERIFICATION_START";
      logStage(stage);

      const claims = await verifier.verify(
        tokens.access_token
      );

      stage = "JWT_VERIFIED";

      logStage(stage, {
        tokenUse: claims.token_use,
        subjectPresent: Boolean(claims.sub)
      });

      // ----------------------------------------
      // Step 3: Verify gateway identity
      // ----------------------------------------

      stage = "GATEWAY_REQUEST_START";
      logStage(stage);

      const gatewayResponse =
        await fetchWithDiagnostics(
          GATEWAY_IDENTITY_URL,
          {
            method: "GET",
            headers: authenticatedHeaders(
              tokens.access_token
            ),
            signal: AbortSignal.timeout(10000)
          },
          "HYBRID_AI_GATEWAY"
        );

      stage = "GATEWAY_RESPONSE";

      logStage(stage, {
        httpStatus: gatewayResponse.status
      });

      if (!gatewayResponse.ok) {
        const status = gatewayResponse.status;

        console.error("MCP_GATEWAY_AUTH_DENIED", {
          httpStatus: status,
          category:
            status === 401
              ? "TOKEN_REJECTED"
              : status === 403
                ? "MEMBERSHIP_DENIED"
                : status === 404
                  ? "ROUTE_NOT_FOUND"
                  : "GATEWAY_ERROR"
        });

        return reply(
          res,
          502,
          "Gateway authentication failed"
        );
      }

      // ----------------------------------------
      // Step 4: Validate gateway identity
      // ----------------------------------------

      stage = "GATEWAY_IDENTITY_PARSE";
      logStage(stage);

      const result = await gatewayResponse.json();
      const identity = result.identity;

      const actorMatches =
        identity?.actorId === claims.sub;

      const tenantPresent =
        typeof identity?.tenantId === "string" &&
        identity.tenantId.length > 0;

      const identityValid =
        result.success === true &&
        identity?.authenticated === true &&
        actorMatches &&
        tenantPresent;

      if (!identityValid) {
        console.error("MCP_IDENTITY_MISMATCH", {
          authenticated:
            identity?.authenticated === true,
          actorMatches,
          tenantPresent
        });

        return reply(
          res,
          502,
          "Gateway identity validation failed"
        );
      }

      console.log("MCP_GATEWAY_AUTH_TEST", {
        gatewayStatus: gatewayResponse.status,
        cognitoVerified: true,
        actorMatchesCognito: actorMatches,
        tenantConfigured: tenantPresent,
        permissions: identity.permissions
      });

      console.log("COGNITO_LOGIN_TEST_PASSED");

      // Initiate Zoho OAuth using the Cognito access token.
const zohoResponse = await fetch(
  "http://127.0.0.1:3001/api/mcp/zoho/connect",
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({})
  }
);

if (!zohoResponse.ok) {
  throw new Error("ZOHO_CONNECT_START_FAILED");
}

const zohoResult = await zohoResponse.json();
const setCookie = zohoResponse.headers.get("set-cookie");

if (!setCookie) {
  throw new Error("ZOHO_OAUTH_COOKIE_MISSING");
}

const cookiePair = setCookie.split(";")[0];

if (!cookiePair.startsWith("mcp_zoho_dev_attempt=")) {
  throw new Error("UNEXPECTED_ZOHO_COOKIE");
}

// Forward only the temporary OAuth cookie to the browser.
// This development bridge is restricted to localhost HTTP.
res.writeHead(302, {
  "Location": zohoResult.authorizationUrl,
  "Set-Cookie": [
    cookiePair,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=300"
  ].join("; "),
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer"
});

return res.end();


console.log("ZOHO_CONNECT_INITIATED", {
  status: zohoResponse.status,
  success: zohoResult.success
});

      // ----------------------------------------
      // Step 5: Check Zoho connection status
      // NEW: Reuses the same Cognito access token
      // ----------------------------------------

      stage = "ZOHO_CONNECTION_STATUS_START";
      logStage(stage);

      const connectionResponse =
        await fetchWithDiagnostics(
          ZOHO_CONNECTION_URL,
          {
            method: "GET",
            headers: authenticatedHeaders(
              tokens.access_token
            ),
            signal: AbortSignal.timeout(10000)
          },
          "ZOHO_CONNECTION_STATUS"
        );

      let connectionResult;

      try {
        connectionResult =
          await connectionResponse.json();
      } catch {
        console.error(
          "ZOHO_CONNECTION_INVALID_RESPONSE"
        );

        return reply(
          res,
          502,
          "Zoho connection endpoint returned invalid JSON"
        );
      }

      if (!connectionResponse.ok) {
        console.error("ZOHO_CONNECTION_STATUS_FAILED", {
          httpStatus: connectionResponse.status,
          error:
            typeof connectionResult?.error === "string"
              ? connectionResult.error
              : "UNKNOWN_ERROR"
        });

        return reply(
          res,
          502,
          "Zoho connection status check failed"
        );
      }

      const statusValid =
        connectionResult?.success === true &&
        connectionResult?.product === "mail" &&
        typeof connectionResult?.connected === "boolean" &&
        (
          connectionResult?.status === "authorized" ||
          connectionResult?.status === "not_connected"
        ) &&
        connectionResult.connected ===
          (connectionResult.status === "authorized");

      if (!statusValid) {
        console.error(
          "ZOHO_CONNECTION_INVALID_RESPONSE_SCHEMA"
        );

        return reply(
          res,
          502,
          "Unexpected Zoho connection status"
        );
      }

      console.log("ZOHO_CONNECTION_STATUS_TEST", {
        httpStatus: connectionResponse.status,
        product: connectionResult.product,
        connected: connectionResult.connected,
        status: connectionResult.status
      });

      console.log(
        "ZOHO_CONNECTION_STATUS_TEST_PASSED"
      );

      // ----------------------------------------
      // Final success
      // ----------------------------------------

      stage = "COMPLETE";

      return reply(
        res,
        200,
        "Cognito login successful.\n" +
        "JWT verified.\n" +
        "Gateway authentication successful.\n" +
        "Employee membership resolved.\n" +
        "Zoho Mail connection status: " +
        connectionResult.status + "\n" +
        "Check your terminal for details."
      );
    }

    if (url.pathname === "/") {
      return reply(
        res,
        200,
        "Cognito development test\n" +
        "Open http://localhost:3000/login"
      );
    }

    return reply(res, 404, "Not found");

  } catch (error) {
    console.error("COGNITO_LOGIN_TEST_FAILED", {
      stage,
      ...classifyError(error)
    });

    return reply(
      res,
      500,
      "Authentication test failed.\n" +
      "Check the terminal for the failing stage."
    );
  }
});

server.on("error", error => {
  console.error("COGNITO_TEST_SERVER_FAILED", {
    ...classifyError(error)
  });

  process.exitCode = 1;
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("COGNITO_TEST_SERVER_READY");
  console.log(
    `Open http://localhost:${PORT}/login`
  );
});
