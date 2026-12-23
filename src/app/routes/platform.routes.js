"use strict";

const express = require("express");

const { requirePermission, sendError } = require("../middleware");
const { MEMBER_ERRORS } = require("../services/member.service");
const { PLATFORM_TENANT_ID } = require("../roles");

const TENANT_ERRORS = Object.freeze({
  TENANT_INVALID: 400,
  TENANT_ALREADY_EXISTS: 409,
  TENANT_NOT_FOUND: 404
});

// Super admin routes: manage organizations and read logs across
// all tenants.
function createPlatformRouter({
  tenants,
  members,
  memberService,
  queryLogs,
  activity
}) {
  const router = express.Router();

  router.use(requirePermission("platform:manage"));

  const actorOf = req => ({
    actorId: req.mcpIdentity.actorId,
    email: req.mcpIdentity.email,
    role: req.mcpIdentity.role
  });

  async function loadTenant(req, res) {
    const tenant = await tenants.get(req.params.tenantId);

    if (!tenant) {
      res.status(404).json({ success: false, error: "TENANT_NOT_FOUND" });
      return null;
    }

    return tenant;
  }

  router.get("/tenants", async (req, res) => {
    try {
      const [list, counts] = await Promise.all([
        tenants.list(),
        members.countByTenant()
      ]);

      const byTenant = new Map(counts.map(row => [row._id, row.members]));

      return res.json({
        success: true,
        tenants: list.map(tenant => ({
          ...tenant,
          memberCount: byTenant.get(tenant.tenantId) || 0
        }))
      });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.post("/tenants", async (req, res) => {
    try {
      if (req.body?.tenantId === PLATFORM_TENANT_ID) {
        throw new Error("TENANT_INVALID");
      }

      const tenant = await tenants.create({
        tenantId: req.body?.tenantId,
        name: req.body?.name,
        createdBy: req.mcpIdentity.actorId
      });

      await activity.record({
        tenantId: tenant.tenantId,
        requestId: req.requestId,
        actor: actorOf(req),
        action: "TENANT_CREATED",
        target: { tenantId: tenant.tenantId },
        details: { name: tenant.name }
      });

      // Optionally create the first organization admin.
      let admin = null;

      if (req.body?.adminEmail) {
        admin = await memberService.add({
          tenantId: tenant.tenantId,
          email: req.body.adminEmail,
          role: "org_admin",
          actor: actorOf(req),
          requestId: req.requestId
        });
      }

      return res.status(201).json({ success: true, tenant, admin });
    } catch (error) {
      return sendError(res, req, error, { ...TENANT_ERRORS, ...MEMBER_ERRORS });
    }
  });

  router.patch("/tenants/:tenantId", async (req, res) => {
    try {
      const tenant = await tenants.update(req.params.tenantId, {
        name: req.body?.name,
        status: req.body?.status
      });

      await activity.record({
        tenantId: tenant.tenantId,
        requestId: req.requestId,
        actor: actorOf(req),
        action: "TENANT_UPDATED",
        target: { tenantId: tenant.tenantId },
        details: { name: tenant.name, status: tenant.status }
      });

      return res.json({ success: true, tenant });
    } catch (error) {
      return sendError(res, req, error, TENANT_ERRORS);
    }
  });

  router.get("/tenants/:tenantId/members", async (req, res) => {
    try {
      const tenant = await loadTenant(req, res);
      if (!tenant) return;

      const list = await members.listForTenant(tenant.tenantId);
      return res.json({ success: true, members: list });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.post("/tenants/:tenantId/members", async (req, res) => {
    try {
      const tenant = await loadTenant(req, res);
      if (!tenant) return;

      const result = await memberService.add({
        tenantId: tenant.tenantId,
        email: req.body?.email,
        role: req.body?.role || "org_admin",
        actor: actorOf(req),
        requestId: req.requestId
      });

      return res.status(201).json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error, MEMBER_ERRORS);
    }
  });

  router.patch("/tenants/:tenantId/members/:cognitoSub", async (req, res) => {
    try {
      const tenant = await loadTenant(req, res);
      if (!tenant) return;

      const member = await memberService.update({
        tenantId: tenant.tenantId,
        cognitoSub: req.params.cognitoSub,
        changes: { role: req.body?.role, status: req.body?.status },
        actor: actorOf(req),
        requestId: req.requestId
      });

      return res.json({ success: true, member });
    } catch (error) {
      return sendError(res, req, error, MEMBER_ERRORS);
    }
  });

  // Logs across tenants; ?tenantId= narrows to one organization.
  router.get("/logs/queries", async (req, res) => {
    try {
      const result = await queryLogs.list(req.query);
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.get("/logs/stats", async (req, res) => {
    try {
      const stats = await queryLogs.stats(req.query);
      return res.json({ success: true, stats });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  router.get("/logs/activity", async (req, res) => {
    try {
      const result = await activity.list(req.query);
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, req, error);
    }
  });

  return router;
}

module.exports = {
  createPlatformRouter
};
