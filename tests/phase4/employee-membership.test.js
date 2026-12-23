
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createEmployeeMembershipRepository
} = require(
  "../../src/mcp/auth/employee-membership"
);

function mockDb(records) {
  return {
    collection(name) {
      assert.equal(name, "mcp_employee_memberships");

      return {
        find(query) {
          return {
            limit() {
              return {
                async toArray() {
                  return records
                    .filter(
                      r =>
                        r.cognitoSub === query.cognitoSub &&
                        r.status === query.status
                    )
                    .slice(0, 2);
                }
              };
            }
          };
        }
      };
    }
  };
}

const employeeA = {
  cognitoSub: "employee-a-sub",
  tenantId: "organization-1",
  status: "active",
  permissions: ["zoho:mail:read"]
};

test("P4-C29: active employee resolved", async () => {
  const repository =
    createEmployeeMembershipRepository(
      mockDb([employeeA])
    );

  const result = await repository.findMembership(
    "employee-a-sub"
  );

  assert.equal(result.tenantId, "organization-1");
  assert.equal(result.actorId, "employee-a-sub");
});

test("P4-C30: unknown employee rejected", async () => {
  const repository =
    createEmployeeMembershipRepository(
      mockDb([employeeA])
    );

  await assert.rejects(
    repository.findMembership("unknown-user"),
    /MCP_MEMBERSHIP_NOT_FOUND/
  );
});

test("P4-C31: inactive employee rejected", async () => {
  const repository =
    createEmployeeMembershipRepository(
      mockDb([
        { ...employeeA, status: "disabled" }
      ])
    );

  await assert.rejects(
    repository.findMembership("employee-a-sub"),
    /MCP_MEMBERSHIP_NOT_FOUND/
  );
});

test("P4-C32: duplicate memberships rejected", async () => {
  const repository =
    createEmployeeMembershipRepository(
      mockDb([
        employeeA,
        { ...employeeA, tenantId: "organization-2" }
      ])
    );

  await assert.rejects(
    repository.findMembership("employee-a-sub"),
    /MCP_MEMBERSHIP_AMBIGUOUS/
  );
});

test("P4-C33: invalid permissions rejected", async () => {
  const repository =
    createEmployeeMembershipRepository(
      mockDb([
        { ...employeeA, permissions: ["zoho:mail:read", null] }
      ])
    );

  await assert.rejects(
    repository.findMembership("employee-a-sub"),
    /MCP_MEMBERSHIP_INVALID/
  );
});

