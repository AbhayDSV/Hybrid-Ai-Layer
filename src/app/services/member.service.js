"use strict";

const { canAssignRole } = require("../roles");

// Shared by org admins (own tenant) and super admins (any tenant).
function createMemberService({ members, directory, activity }) {
  async function add({ tenantId, email, role, actor, requestId }) {
    if (!canAssignRole(actor.role, role)) {
      throw new Error("ROLE_NOT_ASSIGNABLE");
    }

    const user = await directory.findOrCreateUser(email);

    const member = await members.upsert({
      cognitoSub: user.sub,
      tenantId,
      email: user.email,
      role,
      createdBy: actor.actorId
    });

    await activity.record({
      tenantId,
      requestId,
      actor,
      action: "MEMBER_ADDED",
      target: { cognitoSub: user.sub, email: user.email },
      details: { role, cognitoUserCreated: user.created }
    });

    return { member, cognitoUserCreated: user.created };
  }

  async function update({ tenantId, cognitoSub, changes, actor, requestId }) {
    const existing = await members.get(tenantId, cognitoSub);

    if (!existing) {
      throw new Error("MEMBER_NOT_FOUND");
    }

    // Admins cannot lock themselves out or change a super admin.
    if (cognitoSub === actor.actorId) {
      throw new Error("CANNOT_MODIFY_SELF");
    }

    if (
      existing.role === "super_admin" &&
      actor.role !== "super_admin"
    ) {
      throw new Error("ROLE_NOT_ASSIGNABLE");
    }

    if (
      changes.role !== undefined &&
      !canAssignRole(actor.role, changes.role)
    ) {
      throw new Error("ROLE_NOT_ASSIGNABLE");
    }

    const member = await members.update(tenantId, cognitoSub, {
      role: changes.role,
      status: changes.status
    });

    await activity.record({
      tenantId,
      requestId,
      actor,
      action: "MEMBER_UPDATED",
      target: { cognitoSub, email: existing.email || null },
      details: {
        from: { role: existing.role, status: existing.status },
        to: { role: member.role, status: member.status }
      }
    });

    return member;
  }

  return Object.freeze({ add, update });
}

const MEMBER_ERRORS = Object.freeze({
  ROLE_NOT_ASSIGNABLE: 403,
  CANNOT_MODIFY_SELF: 400,
  MEMBER_NOT_FOUND: 404,
  MEMBER_INVALID: 400,
  MEMBER_EMAIL_INVALID: 400,
  MEMBER_BELONGS_TO_OTHER_TENANT: 409,
  COGNITO_USER_INVALID: 502
});

module.exports = {
  createMemberService,
  MEMBER_ERRORS
};
