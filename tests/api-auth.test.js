
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const authenticate = require(
  "../src/middleware/authenticate"
);

if (typeof authenticate !== "function") {
  throw new Error(
    "Expected authenticate.js to export a middleware function"
  );
}

if (!process.env.API_KEY) {
  throw new Error("API_KEY is missing from .env");
}

// Test the REAL authentication middleware.
// The test endpoint does not call MongoDB, Ollama or AWS.
const app = express();

app.use(express.json());

app.post(
  "/test-auth",
  authenticate,
  (req, res) => {
    res.status(200).json({
      success: true,
      authenticated: true
    });
  }
);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => {
      resolve(instance);
    });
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

async function sendRequest(apiKey) {
  const headers = {
    "Content-Type": "application/json"
  };

  if (apiKey !== null) {
    headers["X-API-Key"] = apiKey;
  }

  const response = await fetch(`${baseUrl}/test-auth`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      query: "Test authentication"
    })
  });

  return {
    status: response.status,
    body: await response.json()
  };
}

// C15: Request with no API key must be rejected.
test("C15: missing API key is rejected", async () => {
  const result = await sendRequest(null);

  assert.equal(result.status, 401);
  assert.notEqual(result.body.authenticated, true);
});

// C16: Request with incorrect API key must be rejected.
test("C16: invalid API key is rejected", async () => {
  const result = await sendRequest(
    "deliberately-invalid-test-key"
  );

  assert.equal(result.status, 401);
  assert.notEqual(result.body.authenticated, true);
});

// C17: Correct API key must be accepted.
test("C17: valid API key is accepted", async () => {
  const result = await sendRequest(process.env.API_KEY);

  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.authenticated, true);
});

