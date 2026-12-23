function tenantContext(req, res, next) {
  const tenantId = process.env.DEV_TENANT_ID;

  if (!tenantId) {
    return res.status(503).json({
      success: false,
      error: "Tenant configuration unavailable",
      request_id: req.requestId
    });
  }

  // Development-only identity associated with
  // the authenticated service API key.
  req.authContext = Object.freeze({
    tenantId,
    actorId: "local-api-client",
    permissions: [
      "documents:upload",
      "documents:read"
    ]
  });

  next();
}

module.exports = tenantContext;
