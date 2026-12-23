"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const localPath = require.resolve(path.join(root, "src/providers/ollama.provider.js"));
const cloudPath = require.resolve(path.join(root, "src/providers/bedrock.provider.js"));
const auditPath = require.resolve(path.join(root, "src/repositories/audit.repository.js"));
const orchestratorPath = require.resolve(path.join(root, "src/orchestration/orchestrator.js"));

// Test doubles replace Ollama, Bedrock and MongoDB.
let localResponse;
let localOptions;
let cloudResponse;
let cloudCalls = 0;
let auditEvents = [];

function mockModule(filename, exports) {
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

mockModule(localPath, {
  generateLocal: async (query, options) => {
    localOptions = options;
    return localResponse;
  }
});

mockModule(cloudPath, {
  generateCloud: async () => {
    cloudCalls++;
    return cloudResponse;
  }
});

mockModule(auditPath, {
  saveAuditEvent: async event => { auditEvents.push(event); }
});

delete require.cache[orchestratorPath];
const { orchestrate } = require(orchestratorPath);

process.env.AUDIT_HMAC_KEY = "test-key";
process.env.CLOUD_FALLBACK_ENABLED = "true";
process.env.BEDROCK_MODEL_ID = "test-model";

const mailContext = {
  hasEvidence: true,
  evidenceCount: 1,
  citations: [{ source_id: "E1", type: "email", subject: "Invoice" }],
  context: JSON.stringify({
    source_id: "E1",
    text: "Email 1 of 1\nFrom: billing@vendor.com\nSubject: Invoice\nReceived: Tue, 01 Sep 2026"
  })
};

const mailUser = {
  tenantId: "t1",
  actorId: "u1",
  permissions: ["zoho:mail:read"]
};

function reset() {
  localResponse = null;
  localOptions = null;
  cloudResponse = null;
  cloudCalls = 0;
  auditEvents = [];
}

test("APP-O1: mail mode uses email evidence locally", async () => {
  reset();
  localResponse = {
    answer: "You have an Invoice email from billing@vendor.com.",
    sufficient: true,
    sourceIds: ["E1"],
    model: "llama"
  };

  const result = await orchestrate("latest mail", "r1", {
    mode: "mail",
    ragContext: mailContext,
    authContext: mailUser
  });

  assert.equal(result.success, true);
  assert.equal(result.provider, "ollama");
  assert.equal(localOptions.evidenceType, "email");
  assert.equal(result.citations[0].source_id, "E1");
});

test("APP-O2: mail mode requires mail permission", async () => {
  reset();

  await assert.rejects(
    orchestrate("latest mail", "r2", {
      mode: "mail",
      ragContext: mailContext,
      authContext: { ...mailUser, permissions: ["documents:read"] }
    }),
    /MAIL_PERMISSION_DENIED/
  );
});

test("APP-O3: mail escalation obeys MAIL_CLOUD_FALLBACK_ENABLED", async () => {
  reset();
  localResponse = { answer: "", sufficient: false, sourceIds: [], model: "llama" };
  process.env.MAIL_CLOUD_FALLBACK_ENABLED = "false";

  const denied = await orchestrate("summarize", "r3", {
    mode: "mail",
    ragContext: mailContext,
    authContext: mailUser
  });

  assert.equal(denied.success, false);
  assert.equal(cloudCalls, 0);
  assert.ok(auditEvents.some(event => event.details?.reason === "MAIL_CLOUD_NOT_AUTHORIZED"));

  reset();
  localResponse = { answer: "", sufficient: false, sourceIds: [], model: "llama" };
  cloudResponse = {
    answer: "The Invoice email from billing@vendor.com needs payment.",
    sufficient: true,
    sourceIds: ["E1"],
    model: "test-model"
  };
  process.env.MAIL_CLOUD_FALLBACK_ENABLED = "true";

  const escalated = await orchestrate("summarize", "r4", {
    mode: "mail",
    ragContext: mailContext,
    authContext: mailUser
  });

  assert.equal(escalated.success, true);
  assert.equal(escalated.provider, "amazon-bedrock");
  assert.equal(escalated.escalated, true);
});

test("APP-O4: allowCloud=false keeps an attempt local", async () => {
  reset();
  localResponse = { answer: "not sure", sufficient: false, model: "llama" };

  const result = await orchestrate("hard question", "r5", {
    mode: "general",
    authContext: mailUser,
    allowCloud: false
  });

  assert.equal(result.success, false);
  assert.equal(cloudCalls, 0);
  assert.ok(auditEvents.some(event => event.details?.reason === "CLOUD_NOT_REQUESTED"));
});
