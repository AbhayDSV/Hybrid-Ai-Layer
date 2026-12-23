
"use strict";

const express = require("express");

const {
  createEmployeeZohoOAuth
} = require("./connections/employee-zoho-oauth");

function createZohoConnectionRoutes({
  db,
  cognitoAuth,
  connectionStore
}) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MCP_DATABASE_REQUIRED");
  }

  if (typeof cognitoAuth !== "function") {
    throw new Error("MCP_COGNITO_AUTH_REQUIRED");
  }

  if (!connectionStore) {
    throw new Error("MCP_CONNECTION_STORE_REQUIRED");
  }

  const router = express.Router();

  const callbackUrl =
    process.env.ZOHO_MCP_CALLBACK_URL ||
    "http://localhost:3001/api/mcp/zoho/callback";

  const service = createEmployeeZohoOAuth({
    db,
    endpointUrl: process.env.ZOHO_MCP_URL,
    callbackUrl,
    encryptionKey: process.env.MCP_TOKEN_ENCRYPTION_KEY
  });

  const ready = service.indexes();

  const isHttps =
    new URL(callbackUrl).protocol === "https:";

  const cookieName = isHttps
    ? "__Host-mcp_zoho_attempt"
    : "mcp_zoho_dev_attempt";

  const cookieOptions = {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax",
    path: "/",
    maxAge: 5 * 60 * 1000
  };

  const clearCookieOptions = {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax",
    path: "/"
  };

  // ----------------------------------------
  // Helpers
  // ----------------------------------------

  function getCookie(req, name) {
    const cookies = String(
      req.headers.cookie || ""
    ).split(";");

    const prefix = `${name}=`;

    const match = cookies
      .map(value => value.trim())
      .find(value => value.startsWith(prefix));

    if (!match) {
      return "";
    }

    try {
      return decodeURIComponent(
        match.slice(prefix.length)
      );
    } catch {
      return "";
    }
  }

  function getErrorCode(error) {
    const value =
      error?.code ||
      error?.message ||
      error?.name ||
      "UNKNOWN_ERROR";

    return String(value)
      .slice(0, 150)
      .replace(/[^a-zA-Z0-9_:-]/g, "_");
  }

  // When the frontend is configured, return the browser to the
  // chatbot with the outcome; otherwise show plain text.
  function sendCallbackResult(res, status, outcome, message) {
    const appBaseUrl = process.env.APP_BASE_URL;

    if (appBaseUrl) {
      const target = new URL("/chat", appBaseUrl);
      target.searchParams.set("zoho", outcome);
      return res.redirect(303, target.toString());
    }

    return res.status(status).type("text").send(message);
  }

  function validateIdentity(req, res) {
    const identity = req.mcpIdentity;

    if (
      identity?.authenticated !== true ||
      !identity.tenantId ||
      !identity.actorId
    ) {
      res.status(401).json({
        success: false,
        error: "AUTH_REQUIRED"
      });

      return null;
    }

    if (
      !Array.isArray(identity.permissions) ||
      !identity.permissions.includes(
        "zoho:mail:read"
      )
    ) {
      res.status(403).json({
        success: false,
        error: "MCP_PERMISSION_DENIED"
      });

      return null;
    }

    return identity;
  }

  // ----------------------------------------
  // Start employee-specific Zoho OAuth
  // ----------------------------------------

  router.post(
    "/zoho/connect",
    cognitoAuth,
    async (req, res) => {
      try {
        await ready;

        const identity = validateIdentity(
          req,
          res
        );

        if (!identity) {
          return;
        }

        const result = await service.start(
          identity
        );

        res.cookie(
          cookieName,
          result.browserNonce,
          cookieOptions
        );

        res.set("Cache-Control", "no-store");

        console.log(
          "MCP_ZOHO_OAUTH_STARTED",
          {
            product: "mail",
            authenticated: true,
            expiresInSeconds:
              result.expiresInSeconds
          }
        );

        return res.status(200).json({
          success: true,
          product: "mail",
          authorizationUrl:
            result.authorizationUrl,
          expiresInSeconds:
            result.expiresInSeconds
        });

      } catch (error) {
        console.error(
          "MCP_ZOHO_CONNECT_FAILED",
          {
            errorCode: getErrorCode(error)
          }
        );

        return res.status(400).json({
          success: false,
          error: "MCP_ZOHO_CONNECT_FAILED"
        });
      }
    }
  );

  // ----------------------------------------
  // Complete Zoho OAuth callback
  // ----------------------------------------

  router.get(
    "/zoho/callback",
    async (req, res) => {
      const browserNonce = getCookie(
        req,
        cookieName
      );

      // Clear temporary browser binding.
      res.clearCookie(
        cookieName,
        clearCookieOptions
      );

      res.set("Cache-Control", "no-store");

      const state = req.query.state;
      const code = req.query.code;

      try {
        await ready;

        if (req.query.error) {
          console.error(
            "MCP_ZOHO_AUTHORIZATION_DENIED"
          );

          return sendCallbackResult(
            res,
            400,
            "denied",
            "Zoho authorization was denied."
          );
        }

        if (
          typeof state !== "string" ||
          typeof code !== "string" ||
          !state ||
          !code
        ) {
          return sendCallbackResult(
            res,
            400,
            "failed",
            "Missing OAuth state or authorization code."
          );
        }

        if (!browserNonce) {
          console.error(
            "MCP_ZOHO_CALLBACK_FAILED",
            {
              errorCode:
                "MCP_BROWSER_COOKIE_MISSING"
            }
          );

          return sendCallbackResult(
            res,
            400,
            "failed",
            "OAuth browser session missing. " +
            "Start Zoho authorization from " +
            "the same browser session."
          );
        }

        await service.finish({
          state,
          code,
          browserNonce,
          issuer:
            typeof req.query.iss === "string"
              ? req.query.iss
              : undefined
        });

        console.log(
          "MCP_ZOHO_CONNECTION_SUCCESS",
          {
            product: "mail"
          }
        );

        return sendCallbackResult(
          res,
          200,
          "connected",
          "Zoho account connected successfully. " +
          "You can close this tab."
        );

      } catch (error) {
        console.error(
          "MCP_ZOHO_CALLBACK_FAILED",
          {
            errorCode: getErrorCode(error),
            browserCookiePresent:
              Boolean(browserNonce),
            oauthStatePresent:
              typeof state === "string",
            authorizationCodePresent:
              typeof code === "string"
          }
        );

        return sendCallbackResult(
          res,
          400,
          "failed",
          "Zoho connection failed. " +
          "Check gateway terminal logs."
        );
      }
    }
  );

  // Disconnect only the currently authenticated employee's own connection.
  router.post("/zoho/disconnect", cognitoAuth, async (req, res) => {
    const identity = validateIdentity(req, res);
    if (!identity) return;
    try {
      const result = await service.disconnectForIdentity(identity);
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, product: "mail", ...result });
    } catch {
      return res.status(500).json({ success: false, error: "MCP_DISCONNECT_FAILED" });
    }
  });

  return {
    router,
    service
  };
}

module.exports = {
  createZohoConnectionRoutes
};
