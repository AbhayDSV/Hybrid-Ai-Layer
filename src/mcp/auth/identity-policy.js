
"use strict";

function validateMcpIdentity(authContext) {
  if (
    !authContext ||
    typeof authContext.tenantId !== "string" ||
    !authContext.tenantId.trim() ||
    typeof authContext.actorId !== "string" ||
    !authContext.actorId.trim() ||
    !Array.isArray(authContext.permissions)
  ) {
    throw new Error("MCP_IDENTITY_INVALID");
  }

  // Phase 3's shared development identity must not
  // be authorized to access employee Zoho accounts.
  if (authContext.actorId === "local-api-client") {
    throw new Error("MCP_USER_IDENTITY_REQUIRED");
  }

  // Every permission must be a well-formed string.
  if (!authContext.permissions.every(
    permission =>
      typeof permission === "string" &&
      permission.trim().length > 0
  )) {
    throw new Error("MCP_PERMISSIONS_INVALID");
  }

  return Object.freeze({
    tenantId: authContext.tenantId,
    actorId: authContext.actorId,
    permissions: Object.freeze(
      [...new Set(authContext.permissions)]
    )
  });
}

function requireMcpPermission(identity, permission) {
  const verified = validateMcpIdentity(identity);

  if (!verified.permissions.includes(permission)) {
    throw new Error("MCP_PERMISSION_DENIED");
  }

  return verified;
}

module.exports = {
  validateMcpIdentity,
  requireMcpPermission
};

