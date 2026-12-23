"use strict";

const express = require("express");

const {
  requirePermission,
  rateLimitPerActor,
  sendError
} = require("../middleware");

const MAX_QUESTION_CHARS = 4000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Routes for every signed-in member: session info and chat.
function createAppRouter({ assistant, connectionStore }) {
  const router = express.Router();

  router.get("/me", async (req, res) => {
    const identity = req.mcpIdentity;

    try {
      // One Zoho MCP connection covers every Zoho app; it is
      // stored under the original "mail" product key.
      const canZoho =
        identity.permissions.includes("zoho:mail:read") &&
        process.env.MCP_ENABLED === "true";

      const zohoConnection = canZoho
        ? await connectionStore.getForIdentity(identity, "mail")
        : null;

      res.set("Cache-Control", "no-store");

      return res.json({
        success: true,
        user: {
          actorId: identity.actorId,
          email: identity.email,
          role: identity.role,
          permissions: [...identity.permissions]
        },
        tenant: {
          tenantId: req.tenant.tenantId,
          name: req.tenant.name
        },
        connections: {
          zoho: canZoho
            ? (zohoConnection ? "authorized" : "not_connected")
            : "not_permitted"
        }
      });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.post(
    "/chat",
    requirePermission("chat:use"),
    rateLimitPerActor({
      limit: Number(process.env.CHAT_RATE_LIMIT_PER_MINUTE || 20),
      windowMs: 60 * 1000
    }),
    async (req, res) => {
      const query = req.body?.query;

      if (
        typeof query !== "string" ||
        !query.trim() ||
        query.length > MAX_QUESTION_CHARS
      ) {
        return res.status(400).json({
          success: false,
          request_id: req.requestId,
          error: "INVALID_QUESTION"
        });
      }

      try {
        const result = await assistant.ask({
          identity: req.mcpIdentity,
          query: query.trim(),
          requestId: req.requestId
        });

        res.set("Cache-Control", "no-store");
        return res.json(result);
      } catch (error) {
        return sendError(res, req, error, {
          AUDIT_WRITE_FAILED: 503,
          QUERY_LOG_INVALID: 500
        });
      }
    }
  );

  // Confirm or cancel a Zoho action that changes data. Only the
  // user who asked can decide, and only once.
  router.post(
    "/actions/:actionId/:decision",
    requirePermission("chat:use"),
    async (req, res) => {
      if (
        !UUID_PATTERN.test(req.params.actionId) ||
        !["confirm", "cancel"].includes(req.params.decision)
      ) {
        return res.status(400).json({
          success: false,
          request_id: req.requestId,
          error: "INVALID_ACTION_ID"
        });
      }

      try {
        const result = await assistant.decideAction({
          identity: req.mcpIdentity,
          actionId: req.params.actionId,
          decision: req.params.decision,
          requestId: req.requestId
        });

        res.set("Cache-Control", "no-store");
        return res.json(result);
      } catch (error) {
        return sendError(res, req, error, {
          ACTION_NOT_FOUND: 404,
          AUDIT_WRITE_FAILED: 503
        });
      }
    }
  );

  return router;
}

module.exports = {
  createAppRouter
};
