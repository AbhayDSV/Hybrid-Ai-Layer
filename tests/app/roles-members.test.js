"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { permissionsForRole, canAssignRole } = require("../../src/app/roles");
const { createEmployeeMembershipRepository } = require("../../src/mcp/auth/employee-membership");
const { createMemberService } = require("../../src/app/services/member.service");
const { requirePermission, requireActiveTenant } = require("../../src/app/middleware");

function membershipDb(records) {
  return {
    collection: () => ({
      find: () => ({ limit: () => ({ toArray: async () => records }) })
    })
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test("APP-P1: roles grant layered permissions", () => {
  assert.ok(permissionsForRole("user").includes("chat:use"));
  assert.ok(!permissionsForRole("user").includes("documents:upload"));
  assert.ok(permissionsForRole("org_admin").includes("members:manage"));
  assert.ok(!permissionsForRole("org_admin").includes("platform:manage"));
  assert.ok(permissionsForRole("super_admin").includes("platform:manage"));
});

test("APP-P2: org admins cannot assign super admin", () => {
  assert.equal(canAssignRole("org_admin", "super_admin"), false);
  assert.equal(canAssignRole("org_admin", "org_admin"), true);
  assert.equal(canAssignRole("user", "user"), false);
  assert.equal(canAssignRole("super_admin", "super_admin"), true);
});

test("APP-P3: membership role expands to permissions", async () => {
  const repo = createEmployeeMembershipRepository(membershipDb([
    { tenantId: "t1", status: "active", role: "org_admin", email: "x@y.com", permissions: [] }
  ]));

  const membership = await repo.findMembership("sub-1");

  assert.equal(membership.role, "org_admin");
  assert.equal(membership.email, "x@y.com");
  assert.ok(membership.permissions.includes("documents:upload"));
});

test("APP-P4: legacy memberships keep only their explicit permissions", async () => {
  const repo = createEmployeeMembershipRepository(membershipDb([
    { tenantId: "t1", status: "active", permissions: ["zoho:mail:read"] }
  ]));

  const membership = await repo.findMembership("sub-1");

  assert.deepEqual([...membership.permissions], ["zoho:mail:read"]);
  assert.equal(membership.role, "user");
});

test("APP-P5: unknown roles are rejected", async () => {
  const repo = createEmployeeMembershipRepository(membershipDb([
    { tenantId: "t1", status: "active", role: "owner", permissions: [] }
  ]));

  await assert.rejects(repo.findMembership("sub-1"), /MCP_MEMBERSHIP_INVALID/);
});

test("APP-P6: member service guards roles and self changes", async () => {
  const activity = [];
  const service = createMemberService({
    members: {
      get: async (tenantId, sub) => ({ cognitoSub: sub, tenantId, role: sub === "boss" ? "super_admin" : "user", status: "active" }),
      update: async (tenantId, sub, changes) => ({ cognitoSub: sub, ...changes }),
      upsert: async member => member
    },
    directory: { findOrCreateUser: async email => ({ sub: "new-sub", email, created: true }) },
    activity: { record: async entry => { activity.push(entry); } }
  });

  const orgAdmin = { actorId: "admin-1", role: "org_admin" };

  await assert.rejects(
    service.add({ tenantId: "t1", email: "n@x.com", role: "super_admin", actor: orgAdmin, requestId: "r" }),
    /ROLE_NOT_ASSIGNABLE/
  );

  await assert.rejects(
    service.update({ tenantId: "t1", cognitoSub: "admin-1", changes: { status: "disabled" }, actor: orgAdmin, requestId: "r" }),
    /CANNOT_MODIFY_SELF/
  );

  await assert.rejects(
    service.update({ tenantId: "t1", cognitoSub: "boss", changes: { status: "disabled" }, actor: orgAdmin, requestId: "r" }),
    /ROLE_NOT_ASSIGNABLE/
  );

  const added = await service.add({ tenantId: "t1", email: "n@x.com", role: "user", actor: orgAdmin, requestId: "r" });

  assert.equal(added.cognitoUserCreated, true);
  assert.equal(activity.at(-1).action, "MEMBER_ADDED");
});

test("APP-P7: permission middleware rejects missing permissions", () => {
  const res = response();
  let nextCalled = false;

  requirePermission("logs:read")(
    { mcpIdentity: { permissions: ["chat:use"] } },
    res,
    () => { nextCalled = true; }
  );

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test("APP-P8: suspended or unknown tenants are denied", async () => {
  const tenants = {
    get: async tenantId => tenantId === "ok"
      ? { tenantId, status: "active" }
      : tenantId === "off" ? { tenantId, status: "suspended" } : null
  };

  for (const [tenantId, expected] of [["ok", 200], ["off", 403], ["missing", 403]]) {
    const res = response();
    const req = { mcpIdentity: { tenantId, role: "user" } };

    await requireActiveTenant(tenants)(req, res, () => {});

    assert.equal(res.statusCode, expected);
  }

  const res = response();
  let nextCalled = false;

  await requireActiveTenant(tenants)(
    { mcpIdentity: { tenantId: "platform", role: "super_admin" } },
    res,
    () => { nextCalled = true; }
  );

  assert.equal(nextCalled, true);
});
