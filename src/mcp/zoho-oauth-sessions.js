
"use strict";

const crypto = require("node:crypto");

const SESSION_TTL_MS = 5 * 60 * 1000;

function hashState(state) {
  return crypto
    .createHash("sha256")
    .update(state)
    .digest("hex");
}

function requireIdentity(identity) {
  if (
    identity?.authenticated !== true ||
    typeof identity.tenantId !== "string" ||
    !identity.tenantId.trim() ||
    typeof identity.actorId !== "string" ||
    !identity.actorId.trim() ||
    !Array.isArray(identity.permissions)
  ) {
    throw new Error("MCP_TRUSTED_IDENTITY_REQUIRED");
  }

  return identity;
}

function createZohoOAuthSessions(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("MCP_DATABASE_REQUIRED");
  }

  const collection = db.collection(
    "mcp_zoho_oauth_attempts"
  );

  async function initializeIndexes() {
    await collection.createIndex(
      { stateHash: 1 },
      {
        unique: true,
        name: "unique_oauth_state"
      }
    );

    await collection.createIndex(
      { expiresAt: 1 },
      {
        expireAfterSeconds: 0,
        name: "oauth_attempt_expiry"
      }
    );
  }

  async function createAttempt(identity, product) {
    const user = requireIdentity(identity);

    if (product !== "mail") {
      throw new Error("OAUTH_PRODUCT_DISABLED");
    }

    if (
      !user.permissions.includes("zoho:mail:read")
    ) {
      throw new Error("OAUTH_PERMISSION_DENIED");
    }

    const state = crypto
      .randomBytes(32)
      .toString("base64url");

    const now = Date.now();

    await collection.insertOne({
      stateHash: hashState(state),
      tenantId: user.tenantId,
      actorId: user.actorId,
      product,
      status: "pending",
      createdAt: new Date(now),
      expiresAt: new Date(now + SESSION_TTL_MS)
    });

    // The raw state is returned once, for the future
    // OAuth redirect flow. Never log it.
    return Object.freeze({
      state,
      expiresInSeconds: SESSION_TTL_MS / 1000
    });
  }

  async function consumeAttempt(identity, product, state) {
    const user = requireIdentity(identity);

    if (
      product !== "mail" ||
      typeof state !== "string" ||
      state.length < 32 ||
      state.length > 512
    ) {
      throw new Error("OAUTH_ATTEMPT_INVALID");
    }

    const result = await collection.findOneAndDelete({
      stateHash: hashState(state),
      tenantId: user.tenantId,
      actorId: user.actorId,
      product,
      status: "pending",
      expiresAt: { $gt: new Date() }
    });

    if (!result) {
      throw new Error("OAUTH_ATTEMPT_NOT_FOUND");
    }

    return Object.freeze({
      tenantId: result.tenantId,
      actorId: result.actorId,
      product: result.product
    });
  }

  return Object.freeze({
    initializeIndexes,
    createAttempt,
    consumeAttempt
  });
}

module.exports = {
  createZohoOAuthSessions
};

