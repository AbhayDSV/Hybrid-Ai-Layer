"use strict";

const crypto = require("node:crypto");

// Zoho actions that change data wait here until the same user
// confirms them. The stored arguments are executed exactly as shown
// to the user; the model is not consulted again.

const TTL_MS = 10 * 60 * 1000;

function createPendingActionRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("PENDING_ACTION_DATABASE_REQUIRED");
  }

  const collection = db.collection("assistant_pending_actions");

  async function indexes() {
    await collection.createIndex({ actionId: 1 }, { unique: true });
    await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });
  }

  async function create({ tenantId, actorId, requestId, tool, app, args, reason }) {
    const now = new Date();

    const action = {
      actionId: crypto.randomUUID(),
      tenantId,
      actorId,
      requestId,
      tool,
      app,
      arguments: args,
      reason: reason || "",
      status: "pending",
      createdAt: now,
      expiresAt: new Date(now.getTime() + TTL_MS)
    };

    await collection.insertOne(action);
    return action;
  }

  // Atomically moves a pending action owned by this user to a new
  // status, so a confirmation can never run twice.
  async function claim({ actionId, tenantId, actorId, status }) {
    return collection.findOneAndUpdate(
      {
        actionId,
        tenantId,
        actorId,
        status: "pending",
        expiresAt: { $gt: new Date() }
      },
      { $set: { status, decidedAt: new Date() } },
      { returnDocument: "after", projection: { _id: 0 } }
    );
  }

  async function finish(actionId, { status, outcome, errorCode = null }) {
    await collection.updateOne(
      { actionId },
      { $set: { status, outcome, errorCode, finishedAt: new Date() } }
    );
  }

  return Object.freeze({ indexes, create, claim, finish });
}

module.exports = {
  createPendingActionRepository
};
