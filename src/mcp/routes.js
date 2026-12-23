
"use strict";

const express = require("express");

const {
  createCognitoMiddleware
} = require("./auth/cognito-auth");

const {
  createEmployeeMembershipRepository
} = require("./auth/employee-membership");

const {
  createConnectionStore
} = require("./connections/connection-store");

const {
  createZohoConnectionRoutes
} = require("./routes-phase4-16");

const {
  createReadToolRoutes
} = require("./routes-read-tools");

function createMcpRoutes(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MCP_DATABASE_REQUIRED");
  }

  // 1. Initialize router
  const router = express.Router();

  // 2. Initialize employee membership repository
  const memberships =
    createEmployeeMembershipRepository(db);

  // 3. Initialize Cognito authentication
  const cognitoAuth = createCognitoMiddleware({
    userPoolId: process.env.COGNITO_USER_POOL_ID,
    clientId: process.env.COGNITO_CLIENT_ID,
    resolveMembership: sub =>
      memberships.findMembership(sub)
  });

  // 4. Initialize connection store
  const connectionStore = createConnectionStore(
    db.collection("mcp_zoho_connections")
  );

  // 5. Employee identity endpoint
  router.get("/me", cognitoAuth, (req, res) => {
    const identity = req.mcpIdentity;

    return res.json({
      success: true,
      identity: {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        permissions: [...identity.permissions],
        authenticated: true
      }
    });
  });

  // 6. Zoho Mail connection status
  router.get(
    "/connections/mail",
    cognitoAuth,
    async (req, res) => {
      try {
        const identity = req.mcpIdentity;

        if (
          !identity.permissions.includes("zoho:mail:read")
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

        return res.json({
          success: true,
          product: "mail",
          connected: Boolean(connection),
          status: connection
            ? "authorized"
            : "not_connected"
        });

      } catch (error) {
        console.error(
          "MCP_CONNECTION_STATUS_FAILED",
          error?.message
        );

        return res.status(500).json({
          success: false,
          error: "MCP_CONNECTION_STATUS_FAILED"
        });
      }
    }
  );

  // 7. Initialize Phase 4.16 routes AFTER cognitoAuth
const {
  router: zohoConnectRoutes,
  service: zohoService
} = createZohoConnectionRoutes({
  db,
  cognitoAuth,
  connectionStore
});

router.use(zohoConnectRoutes);

router.use(
  createReadToolRoutes({
    db,
    cognitoAuth,
    connectionStore,
    zohoService
  })
);

  // Shared with the application routes (chat, admin, platform)
  // so they use the same identity and Zoho connections.
  router.services = Object.freeze({
    cognitoAuth,
    connectionStore,
    zohoService
  });

  return router;
}

module.exports = {
  createMcpRoutes
};
