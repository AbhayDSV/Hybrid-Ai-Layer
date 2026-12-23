
"use strict";

const {
  validateMcpIdentity
} = require("./identity-policy");

const PRODUCTS = new Set([
  "mail",
  "crm",
  "desk",
  "projects"
]);

function validateZohoAccountMapping({
  authContext,
  connection
}) {
  const identity = validateMcpIdentity(authContext);

  if (!connection || typeof connection !== "object") {
    throw new Error("ZOHO_CONNECTION_REQUIRED");
  }

  if (
    typeof connection.tenantId !== "string" ||
    typeof connection.actorId !== "string" ||
    typeof connection.product !== "string" ||
    typeof connection.connectionId !== "string"
  ) {
    throw new Error("ZOHO_CONNECTION_INVALID");
  }

  if (
    !connection.tenantId.trim() ||
    !connection.actorId.trim() ||
    !connection.connectionId.trim()
  ) {
    throw new Error("ZOHO_CONNECTION_INVALID");
  }

  if (!PRODUCTS.has(connection.product)) {
    throw new Error("ZOHO_PRODUCT_NOT_SUPPORTED");
  }

  if (connection.tenantId !== identity.tenantId) {
    throw new Error("ZOHO_CROSS_TENANT_ACCESS_DENIED");
  }

  if (connection.actorId !== identity.actorId) {
    throw new Error("ZOHO_CROSS_USER_ACCESS_DENIED");
  }

  if (connection.status !== "authorized") {
    throw new Error("ZOHO_CONNECTION_NOT_AUTHORIZED");
  }

  const requiredPermission =
    `zoho:${connection.product}:read`;

  if (!identity.permissions.includes(requiredPermission)) {
    throw new Error("ZOHO_PRODUCT_PERMISSION_DENIED");
  }

  return Object.freeze({
    tenantId: identity.tenantId,
    actorId: identity.actorId,
    product: connection.product,
    connectionId: connection.connectionId
  });
}

module.exports = {
  validateZohoAccountMapping
};


