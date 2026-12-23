"use strict";

// Roles are resolved server-side from the membership store.
// Permissions are never taken from the Cognito token.

const USER_PERMISSIONS = Object.freeze([
  "chat:use",
  "documents:read",
  "zoho:mail:read"
]);

const ORG_ADMIN_PERMISSIONS = Object.freeze([
  ...USER_PERMISSIONS,
  "documents:upload",
  "documents:delete",
  "logs:read",
  "members:manage"
]);

const SUPER_ADMIN_PERMISSIONS = Object.freeze([
  ...ORG_ADMIN_PERMISSIONS,
  "platform:manage"
]);

const ROLE_PERMISSIONS = Object.freeze({
  user: USER_PERMISSIONS,
  org_admin: ORG_ADMIN_PERMISSIONS,
  super_admin: SUPER_ADMIN_PERMISSIONS
});

const ROLES = Object.freeze(Object.keys(ROLE_PERMISSIONS));

// Tenant used for platform operators who do not belong
// to a customer organization.
const PLATFORM_TENANT_ID = "platform";

function isRole(role) {
  return typeof role === "string" &&
    Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role);
}

function permissionsForRole(role, extra = []) {
  if (!isRole(role)) {
    throw new Error("ROLE_INVALID");
  }

  return Object.freeze([
    ...new Set([...ROLE_PERMISSIONS[role], ...extra])
  ]);
}

// Org admins may assign only roles at or below their own.
function canAssignRole(actorRole, targetRole) {
  if (!isRole(targetRole)) return false;
  if (actorRole === "super_admin") return true;
  if (actorRole === "org_admin") return targetRole !== "super_admin";
  return false;
}

module.exports = {
  ROLES,
  PLATFORM_TENANT_ID,
  isRole,
  permissionsForRole,
  canAssignRole
};
