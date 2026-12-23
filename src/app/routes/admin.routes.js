"use strict";

const express = require("express");
const multer = require("multer");

const { uploadDocument } = require("../../services/document.service");
const { requirePermission, sendError } = require("../middleware");
const { MEMBER_ERRORS } = require("../services/member.service");

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1,
    fields: 0,
    parts: 1
  }
});

// Organization admin routes. Every query is scoped to the
// admin's own tenant from the verified identity, never from
// request input.
function createAdminRouter({
  documentsAdmin,
  memberService,
  members,
  queryLogs,
  activity
}) {
  const router = express.Router();

  const actorOf = req => ({
    actorId: req.mcpIdentity.actorId,
    email: req.mcpIdentity.email,
    role: req.mcpIdentity.role
  });

  // -----------------------------------------
  // Documents (RAG knowledge base)
  // -----------------------------------------

  router.get("/documents", requirePermission("documents:upload"), async (req, res) => {
    try {
      const documents = await documentsAdmin.list(req.mcpIdentity.tenantId);
      return res.json({ success: true, documents });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.post(
    "/documents",
    requirePermission("documents:upload"),
    (req, res, next) => {
      upload.single("file")(req, res, error => {
        if (!error) return next();

        if (error instanceof multer.MulterError) {
          return res.status(400).json({
            success: false,
            request_id: req.requestId,
            error: error.code === "LIMIT_FILE_SIZE"
              ? "FILE_TOO_LARGE"
              : "INVALID_UPLOAD"
          });
        }

        next(error);
      });
    },
    async (req, res) => {
      const actor = actorOf(req);

      try {
        const document = await uploadDocument({
          file: req.file,
          authContext: {
            tenantId: req.mcpIdentity.tenantId,
            actorId: req.mcpIdentity.actorId,
            permissions: req.mcpIdentity.permissions
          },
          requestId: req.requestId
        });

        await activity.record({
          tenantId: req.mcpIdentity.tenantId,
          requestId: req.requestId,
          actor,
          action: "DOCUMENT_UPLOADED",
          target: { documentId: document.document_id },
          details: {
            originalName: req.file?.originalname?.slice(0, 200) || null,
            sizeBytes: req.file?.size || null
          }
        });

        return res.status(201).json({ success: true, document });
      } catch (error) {
        await activity.record({
          tenantId: req.mcpIdentity.tenantId,
          requestId: req.requestId,
          actor,
          action: "DOCUMENT_UPLOADED",
          outcome: "failure",
          details: { statusCode: error.statusCode || 500 }
        }).catch(() => {});

        // document.service raises user-safe messages with a statusCode.
        if (error.statusCode) {
          return res.status(error.statusCode).json({
            success: false,
            request_id: req.requestId,
            error: error.message
          });
        }

        return sendError(res, req, error);
      }
    }
  );

  router.delete(
    "/documents/:documentId",
    requirePermission("documents:delete"),
    async (req, res) => {
      if (!UUID_PATTERN.test(req.params.documentId)) {
        return res.status(400).json({ success: false, error: "INVALID_DOCUMENT_ID" });
      }

      try {
        const result = await documentsAdmin.remove(
          req.mcpIdentity.tenantId,
          req.params.documentId,
          req.mcpIdentity.actorId
        );

        await activity.record({
          tenantId: req.mcpIdentity.tenantId,
          requestId: req.requestId,
          actor: actorOf(req),
          action: "DOCUMENT_DELETED",
          target: { documentId: result.documentId },
          details: {
            previousStatus: result.previousStatus,
            chunksDeleted: result.chunksDeleted,
            storageDeleted: result.storageDeleted
          }
        });

        return res.json({ success: true, ...result });
      } catch (error) {
        return sendError(res, req, error, {
          DOCUMENT_NOT_FOUND: 404,
          DOCUMENT_BUSY: 409
        });
      }
    }
  );

  // -----------------------------------------
  // Members
  // -----------------------------------------

  router.get("/members", requirePermission("members:manage"), async (req, res) => {
    try {
      const list = await members.listForTenant(req.mcpIdentity.tenantId);
      return res.json({ success: true, members: list });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.post("/members", requirePermission("members:manage"), async (req, res) => {
    try {
      const result = await memberService.add({
        tenantId: req.mcpIdentity.tenantId,
        email: req.body?.email,
        role: req.body?.role || "user",
        actor: actorOf(req),
        requestId: req.requestId
      });

      return res.status(201).json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error, MEMBER_ERRORS);
    }
  });

  router.patch("/members/:cognitoSub", requirePermission("members:manage"), async (req, res) => {
    try {
      const member = await memberService.update({
        tenantId: req.mcpIdentity.tenantId,
        cognitoSub: req.params.cognitoSub,
        changes: {
          role: req.body?.role,
          status: req.body?.status
        },
        actor: actorOf(req),
        requestId: req.requestId
      });

      return res.json({ success: true, member });
    } catch (error) {
      return sendError(res, req, error, MEMBER_ERRORS);
    }
  });

  // -----------------------------------------
  // Logs
  // -----------------------------------------

  router.get("/logs/queries", requirePermission("logs:read"), async (req, res) => {
    try {
      const result = await queryLogs.list({
        ...req.query,
        tenantId: req.mcpIdentity.tenantId
      });

      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.get("/logs/stats", requirePermission("logs:read"), async (req, res) => {
    try {
      const stats = await queryLogs.stats({
        ...req.query,
        tenantId: req.mcpIdentity.tenantId
      });

      return res.json({ success: true, stats });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.get("/logs/activity", requirePermission("logs:read"), async (req, res) => {
    try {
      const result = await activity.list({
        ...req.query,
        tenantId: req.mcpIdentity.tenantId
      });

      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  return router;
}

module.exports = {
  createAdminRouter
};
