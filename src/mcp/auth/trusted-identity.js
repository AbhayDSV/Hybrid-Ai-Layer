
"use strict";

const {
  validateMcpIdentity
} = require("./identity-policy");

function createTrustedMcpIdentity({
  verifiedClaims,
  permissions
}) {
  if (
    !verifiedClaims ||
    verifiedClaims.verified !== true ||
    typeof verifiedClaims.issuer !== "string" ||
    !verifiedClaims.issuer.trim() ||
    typeof verifiedClaims.subject !== "string" ||
    !verifiedClaims.subject.trim() ||
    typeof verifiedClaims.tenantId !== "string" ||
    !verifiedClaims.tenantId.trim() ||
    !Array.isArray(permissions)
  ) {
    throw new Error("UNVERIFIED_MCP_IDENTITY");
  }

  const identity = validateMcpIdentity({
    tenantId: verifiedClaims.tenantId,
    actorId: verifiedClaims.subject,
    permissions
  });

  return Object.freeze({
    ...identity,
    issuer: verifiedClaims.issuer,
    authenticated: true
  });
}

module.exports = {
  createTrustedMcpIdentity
};

