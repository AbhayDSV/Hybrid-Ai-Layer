
"use strict";

const { randomUUID } = require("node:crypto");

const MIN_LEASE_SECONDS = 60;
const MAX_LEASE_SECONDS = 900;

function createDocumentProcessingLeaseRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("PROCESSING_DB_REQUIRED");
  }

  const documents = db.collection("documents");

  if (
    !documents ||
    typeof documents.updateOne !== "function"
  ) {
    throw new Error("PROCESSING_COLLECTION_REQUIRED");
  }

  function validateIdentity(tenantId, documentId) {
    for (const value of [tenantId, documentId]) {
      if (
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 256
      ) {
        throw new Error("PROCESSING_IDENTITY_INVALID");
      }
    }
  }

  function validateTime(now, leaseSeconds) {
    if (
      !(now instanceof Date) ||
      !Number.isFinite(now.getTime())
    ) {
      throw new Error("PROCESSING_TIME_INVALID");
    }

    if (
      !Number.isSafeInteger(leaseSeconds) ||
      leaseSeconds < MIN_LEASE_SECONDS ||
      leaseSeconds > MAX_LEASE_SECONDS
    ) {
      throw new Error("PROCESSING_LEASE_INVALID");
    }
  }

  function validateToken(token) {
    if (
      typeof token !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(token)
    ) {
      throw new Error("PROCESSING_TOKEN_INVALID");
    }
  }

  function leaseExpiry(now, leaseSeconds) {
    return new Date(
      now.getTime() + leaseSeconds * 1000
    );
  }

  // Only starts a new processing attempt for
  // documents in a normally eligible state.
  async function claimFresh({
    tenantId,
    documentId,
    now = new Date(),
    leaseSeconds = 600
  }) {
    validateIdentity(tenantId, documentId);
    validateTime(now, leaseSeconds);

    const token = randomUUID();
    const expiresAt = leaseExpiry(now, leaseSeconds);

    const result = await documents.updateOne(
      {
        tenantId,
        documentId,
        status: {
          $in: ["uploaded", "processing_failed"]
        }
      },
      {
        $set: {
          status: "processing",
          embeddingStatus: "processing",
          processingToken: token,
          processingLeaseUntil: expiresAt,
          processingStartedAt: now,
          updatedAt: now
        },
        $unset: {
          processingError: ""
        }
      }
    );

    if (result.matchedCount !== 1) {
      return null;
    }

    return { tenantId, documentId, token, expiresAt };
  }

  // Atomic compare-and-swap recovery.
  // Legacy processing records without a token
  // are deliberately excluded.
  async function reclaimExpired({
    tenantId,
    documentId,
    now = new Date(),
    leaseSeconds = 600
  }) {
    validateIdentity(tenantId, documentId);
    validateTime(now, leaseSeconds);

    const token = randomUUID();
    const expiresAt = leaseExpiry(now, leaseSeconds);

    const result = await documents.updateOne(
      {
        tenantId,
        documentId,
        status: "processing",
        processingToken: {
          $type: "string",
          $ne: ""
        },
        processingLeaseUntil: {
          $type: "date",
          $lte: now
        }
      },
      {
        $set: {
          processingToken: token,
          processingLeaseUntil: expiresAt,
          processingStartedAt: now,
          updatedAt: now
        }
      }
    );

    if (result.matchedCount !== 1) {
      return null;
    }

    return { tenantId, documentId, token, expiresAt };
  }

  // An old worker cannot extend a replaced lease.
  async function renew({
    tenantId,
    documentId,
    token,
    now = new Date(),
    leaseSeconds = 600
  }) {
    validateIdentity(tenantId, documentId);
    validateToken(token);
    validateTime(now, leaseSeconds);

    const expiresAt = leaseExpiry(now, leaseSeconds);

    const result = await documents.updateOne(
      {
        tenantId,
        documentId,
        status: "processing",
        processingToken: token,
        processingLeaseUntil: { $gt: now }
      },
      {
        $set: {
          processingLeaseUntil: expiresAt,
          updatedAt: now
        }
      }
    );

    return result.matchedCount === 1
      ? { expiresAt }
      : null;
  }

  // Verify ownership before any irreversible work.
  async function verifyOwnership({
    tenantId,
    documentId,
    token,
    now = new Date()
  }) {
    validateIdentity(tenantId, documentId);
    validateToken(token);
    validateTime(now, 600);

    if (typeof documents.findOne !== "function") {
      throw new Error("PROCESSING_FIND_REQUIRED");
    }

    const document = await documents.findOne(
      {
        tenantId,
        documentId,
        status: "processing",
        processingToken: token,
        processingLeaseUntil: { $gt: now }
      },
      {
        projection: { _id: 1 }
      }
    );

    return Boolean(document);
  }

  async function finalize({
    tenantId,
    documentId,
    token,
    now = new Date(),
    outcome,
    chunkCount,
    embeddingModel,
    dimensions,
    reason
  }) {
    validateIdentity(tenantId, documentId);
    validateToken(token);
    validateTime(now, 600);

    if (!["processed", "processing_failed"].includes(
      outcome
    )) {
      throw new Error("PROCESSING_OUTCOME_INVALID");
    }

    let fields;

    if (outcome === "processed") {
      if (
        !Number.isSafeInteger(chunkCount) ||
        chunkCount < 1 ||
        typeof embeddingModel !== "string" ||
        !embeddingModel.trim() ||
        !Number.isSafeInteger(dimensions) ||
        dimensions < 1
      ) {
        throw new Error("PROCESSING_RESULT_INVALID");
      }

      fields = {
        status: "processed",
        embeddingStatus: "completed",
        chunkCount,
        embeddingModel,
        embeddingDimensions: dimensions,
        processedAt: now,
        updatedAt: now
      };
    } else {
      if (
        typeof reason !== "string" ||
        !reason.trim()
      ) {
        throw new Error("PROCESSING_FAILURE_REASON_REQUIRED");
      }

      fields = {
        status: "processing_failed",
        embeddingStatus: "failed",
        processingError: reason.slice(0, 128),
        updatedAt: now
      };
    }

    const result = await documents.updateOne(
      {
        tenantId,
        documentId,
        status: "processing",
        processingToken: token,
        processingLeaseUntil: { $gt: now }
      },
      {
        $set: fields,
        $unset: {
          processingToken: "",
          processingLeaseUntil: ""
        }
      }
    );

    if (result.matchedCount !== 1) {
      throw new Error("PROCESSING_LEASE_NOT_OWNED");
    }

    return { tenantId, documentId, status: outcome };
  }

  return {
    claimFresh,
    reclaimExpired,
    renew,
    verifyOwnership,
    finalize
  };
}

module.exports = {
  createDocumentProcessingLeaseRepository
};

