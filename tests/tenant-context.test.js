
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const authenticate =
  require("../src/middleware/authenticate");

const tenantContext =
  require("../src/middleware/tenant-context");

if (!process.env.API_KEY) {
  throw new Error("API_KEY is not configured");
}

if (!process.env.DEV_TENANT_ID) {
  throw new Error("DEV_TENANT_ID is not configured");
}

// Temporary Express app.
// Uses real authentication and tenant middleware.
// Does not connect to MongoDB, S3, Ollama or Bedrock.
const app = express();

app.use(express.json());

app.post(
  "/test-tenant",
  authenticate,
  tenantContext,
  (req, res) => {
    res.status(200).json({
      success: true,

      // Only the trusted server-derived context
      // is returned by this TEST endpoint.
      tenant_id: req.authContext?.tenantId,
      actor_id: req.authContext?.actorId,
      permissions: req.authContext?.permissions
    });
  }
);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise(resolve => {
    const instance = app.listen(
      0,
      "127.0.0.1",
      () => resolve(instance)
    );
  });

  const address = server.address();

  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close(error =>
        error ? reject(error) : resolve()
      );
    });
  }
});

async function requestTenant({
  apiKey = process.env.API_KEY,
  body = {},
  headers = {}
} = {}) {
  const requestHeaders = {
    "Content-Type": "application/json",
    ...headers
  };

  if (apiKey !== null) {
    requestHeaders["X-API-Key"] = apiKey;
  }

  const response = await fetch(
    `${baseUrl}/test-tenant`,
    {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body)
    }
  );

  return {
    status: response.status,
    body: await response.json()
  };
}

const expectedTenant = process.env.DEV_TENANT_ID;
const forgedTenant = "tenant-another-company";

// C18: Correct tenant comes from server configuration.
test("C18: server assigns trusted tenant ID", async () => {
  const result = await requestTenant();

  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);

  assert.equal(
    result.body.tenant_id,
    expectedTenant
  );

  assert.equal(
    result.body.actor_id,
    "local-api-client"
  );

  assert.ok(
    result.body.permissions.includes("documents:read")
  );
});

// C19: JSON tenant override must be ignored.
test("C19: JSON tenant override is ignored", async () => {
  const result = await requestTenant({
    body: {
      tenant_id: forgedTenant,
      tenantId: forgedTenant,
      query: "Access another company"
    }
  });

  assert.equal(result.status, 200);

  assert.equal(
    result.body.tenant_id,
    expectedTenant
  );

  assert.notEqual(
    result.body.tenant_id,
    forgedTenant
  );
});

// C20: HTTP header tenant override must be ignored.
test("C20: header tenant override is ignored", async () => {
  const result = await requestTenant({
    headers: {
      "X-Tenant-ID": forgedTenant
    }
  });

  assert.equal(result.status, 200);

  assert.equal(
    result.body.tenant_id,
    expectedTenant
  );
});

// C21: Simultaneous header and body overrides fail.
test("C21: all tenant overrides are ignored", async () => {
  const result = await requestTenant({
    headers: {
      "X-Tenant-ID": forgedTenant,
      "X-Organization-ID": forgedTenant
    },
    body: {
      tenant_id: forgedTenant,
      tenantId: forgedTenant,
      organization_id: forgedTenant,
      authContext: {
        tenantId: forgedTenant,
        permissions: ["admin"]
      }
    }
  });

  assert.equal(result.status, 200);

  assert.equal(
    result.body.tenant_id,
    expectedTenant
  );

  assert.notEqual(
    result.body.tenant_id,
    forgedTenant
  );

  // The user must not gain additional permissions.
  assert.ok(
    !result.body.permissions.includes("admin")
  );
});

// C22: Forged tenant does not bypass authentication.
test("C22: missing API key is rejected", async () => {
  const result = await requestTenant({
    apiKey: null,
    headers: {
      "X-Tenant-ID": forgedTenant
    },
    body: {
      tenant_id: forgedTenant
    }
  });

  assert.equal(result.status, 401);

  assert.notEqual(
    result.body.tenant_id,
    forgedTenant
  );
});

