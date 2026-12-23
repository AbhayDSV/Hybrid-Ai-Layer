
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createCognitoMiddleware
} = require("../../src/mcp/auth/cognito-auth");

const {
  createEmployeeMembershipRepository
} = require("../../src/mcp/auth/employee-membership");

function createDb(records) {
  return {
    collection(name) {
      assert.equal(
        name,
        "mcp_employee_memberships"
      );

      return {
        find(query) {
          return {
            limit(n) {
              return {
                async toArray() {
                  return records
                    .filter(r =>
                      r.cognitoSub === query.cognitoSub &&
                      r.status === query.status
                    )
                    .slice(0, n);
                }
              };
            }
          };
        }
      };
    }
  };
}

function makeResponse() {
  return {
    statusCode: 200,
    body: null,

    status(code) {
      this.statusCode = code;
      return this;
    },

    json(data) {
      this.body = data;
      return this;
    }
  };
}

function createMiddleware(records, users) {
  const repository =
    createEmployeeMembershipRepository(
      createDb(records)
    );

  const verifier = {
    async verify(token) {
      if (!users[token]) {
        throw new Error("INVALID_TOKEN");
      }

      return {
        sub: users[token],
        iss: "test-cognito-issuer"
      };
    }
  };

  return createCognitoMiddleware({
    verifier,
    resolveMembership: sub =>
      repository.findMembership(sub)
  });
}

const memberships = [
  {
    cognitoSub: "employee-a",
    tenantId: "organization-1",
    status: "active",
    permissions: ["zoho:mail:read"]
  },
  {
    cognitoSub: "employee-b",
    tenantId: "organization-1",
    status: "active",
    permissions: ["documents:read"]
  }
];

test("P4-C34: Employee A gets own permissions", async () => {
  const middleware = createMiddleware(
    memberships,
    { tokenA: "employee-a" }
  );

  const req = {
    headers: {
      authorization: "Bearer tokenA"
    }
  };

  const res = makeResponse();
  let nextCalled = false;

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.mcpIdentity.actorId, "employee-a");
  assert.deepEqual(
    [...req.mcpIdentity.permissions],
    ["zoho:mail:read"]
  );
});

test("P4-C35: Employee B cannot inherit A permissions", async () => {
  const middleware = createMiddleware(
    memberships,
    { tokenB: "employee-b" }
  );

  const req = {
    headers: {
      authorization: "Bearer tokenB"
    }
  };

  const res = makeResponse();
  let nextCalled = false;

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.mcpIdentity.actorId, "employee-b");
  assert.equal(
    req.mcpIdentity.permissions.includes(
      "zoho:mail:read"
    ),
    false
  );
});

test("P4-C36: unknown employee denied", async () => {
  const middleware = createMiddleware(
    memberships,
    { tokenC: "employee-c" }
  );

  const req = {
    headers: {
      authorization: "Bearer tokenC"
    }
  };

  const res = makeResponse();
  let nextCalled = false;

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.notEqual(res.statusCode, 200);
});

test("P4-C37: invalid token denied", async () => {
  const middleware = createMiddleware(
    memberships,
    { tokenA: "employee-a" }
  );

  const req = {
    headers: {
      authorization: "Bearer invalidToken"
    }
  };

  const res = makeResponse();
  let nextCalled = false;

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

