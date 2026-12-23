"use strict";

const { PLATFORM_TENANT_ID } = require("./roles");

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.mcpIdentity?.permissions?.includes(permission)) {
      return res.status(403).json({
        success: false,
        request_id: req.requestId,
        error: "FORBIDDEN"
      });
    }

    next();
  };
}

// Every request must belong to an existing, active organization.
// Platform super admins use the reserved "platform" tenant.
function requireActiveTenant(tenants) {
  return async (req, res, next) => {
    const identity = req.mcpIdentity;

    if (
      identity?.role === "super_admin" &&
      identity.tenantId === PLATFORM_TENANT_ID
    ) {
      req.tenant = { tenantId: PLATFORM_TENANT_ID, name: "Platform", status: "active" };
      return next();
    }

    try {
      const tenant = await tenants.get(identity?.tenantId);

      if (!tenant || tenant.status !== "active") {
        return res.status(403).json({
          success: false,
          request_id: req.requestId,
          error: "TENANT_INACTIVE"
        });
      }

      req.tenant = tenant;
      next();
    } catch (error) {
      next(error);
    }
  };
}

// Small in-memory fixed-window limiter per user. Adequate for a
// single gateway instance; use a shared store when scaling out.
function rateLimitPerActor({ limit, windowMs }) {
  const windows = new Map();

  return (req, res, next) => {
    const key = `${req.mcpIdentity.tenantId}:${req.mcpIdentity.actorId}`;
    const now = Date.now();
    const current = windows.get(key);

    if (!current || current.resetAt <= now) {
      windows.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (current.count >= limit) {
      res.set("Retry-After", String(Math.ceil((current.resetAt - now) / 1000)));

      return res.status(429).json({
        success: false,
        request_id: req.requestId,
        error: "RATE_LIMITED"
      });
    }

    current.count += 1;
    next();
  };
}

// Maps known error codes to HTTP responses without leaking
// internal messages.
function sendError(res, req, error, known = {}) {
  const code = String(error?.message || "");
  const status = known[code];

  if (status) {
    return res.status(status).json({
      success: false,
      request_id: req.requestId,
      error: code
    });
  }

  console.error("APP_REQUEST_FAILED", {
    request_id: req.requestId,
    path: req.path,
    error_type: error?.name || "Error",
    error_code: code.slice(0, 80)
  });

  return res.status(500).json({
    success: false,
    request_id: req.requestId,
    error: "REQUEST_FAILED"
  });
}

module.exports = {
  requirePermission,
  requireActiveTenant,
  rateLimitPerActor,
  sendError
};
