
"use strict";

const {
  getDocument
} = require("../repositories/document.repository");

const {
  processDocument
} = require("./document-processor");

const MAX_MESSAGE_BYTES = 64 * 1024;

function createDocumentSqsWorkerService({
  getDocumentFn = getDocument,
  processDocumentFn = processDocument
} = {}) {
  if (
    typeof getDocumentFn !== "function" ||
    typeof processDocumentFn !== "function"
  ) {
    throw new Error("WORKER_DEPENDENCIES_INVALID");
  }

  async function handleMessage(
    message,
    { signal } = {}
  ) {
    // Do not process a cancelled message.
    function assertNotAborted() {
      if (signal?.aborted) {
        throw new Error(
          "DOCUMENT_PROCESSING_ABORTED",
          { cause: signal.reason }
        );
      }
    }

    assertNotAborted();

    if (!message || typeof message.Body !== "string") {
      throw new Error("SQS_MESSAGE_BODY_REQUIRED");
    }

    if (
      Buffer.byteLength(message.Body, "utf8") >
      MAX_MESSAGE_BYTES
    ) {
      throw new Error("SQS_MESSAGE_TOO_LARGE");
    }

    let payload;

    try {
      payload = JSON.parse(message.Body);
    } catch {
      throw new Error("SQS_MESSAGE_INVALID_JSON");
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      payload.schemaVersion !== 1 ||
      payload.eventType !==
        "DOCUMENT_PROCESSING_REQUESTED"
    ) {
      throw new Error("SQS_MESSAGE_SCHEMA_INVALID");
    }

    const requiredFields = [
      "tenantId",
      "documentId",
      "outboxId",
      "requestId"
    ];

    for (const field of requiredFields) {
      if (
        typeof payload[field] !== "string" ||
        !payload[field].trim() ||
        payload[field].length > 256
      ) {
        throw new Error("SQS_MESSAGE_IDENTITY_INVALID");
      }
    }

    if (
      typeof payload.documentChecksum !== "string" ||
      !/^[a-fA-F0-9]{64}$/.test(
        payload.documentChecksum
      )
    ) {
      throw new Error("SQS_MESSAGE_CHECKSUM_INVALID");
    }

    const {
      tenantId,
      documentId,
      requestId,
      outboxId,
      documentChecksum
    } = payload;

    assertNotAborted();

    // Tenant-scoped document lookup.
    const document = await getDocumentFn(
      tenantId,
      documentId
    );

    assertNotAborted();

    if (!document) {
      throw new Error("WORKER_DOCUMENT_NOT_FOUND");
    }

    if (
      document.tenantId !== tenantId ||
      document.documentId !== documentId
    ) {
      throw new Error(
        "WORKER_DOCUMENT_IDENTITY_MISMATCH"
      );
    }

    if (
      !document.checksumSha256 ||
      document.checksumSha256.toLowerCase() !==
        documentChecksum.toLowerCase()
    ) {
      throw new Error(
        "WORKER_DOCUMENT_CHECKSUM_MISMATCH"
      );
    }

    // A previously completed document is idempotent.
    // Do not reprocess duplicate SQS deliveries.
    if (document.status === "processed") {
      assertNotAborted();

      return {
        status: "already_processed",
        tenantId,
        documentId,
        outboxId
      };
    }

    // An active processing lease belongs to another
    // execution. Leave the message available for retry.
    if (document.status === "processing") {
      throw new Error(
        "WORKER_DOCUMENT_PROCESSING_IN_PROGRESS"
      );
    }

    if (
      !["uploaded", "processing_failed"].includes(
        document.status
      )
    ) {
      throw new Error(
        "WORKER_DOCUMENT_NOT_READY"
      );
    }

    assertNotAborted();

    // Reuse the existing fenced document processor,
    // forwarding the cancellation signal.
    const result = await processDocumentFn({
  tenantId,
  documentId,
  requestId,
  ...(signal !== undefined ? { signal } : {})
});

    assertNotAborted();

    if (
      !result ||
      result.status !== "processed"
    ) {
      throw new Error(
        "WORKER_PROCESSING_NOT_CONFIRMED"
      );
    }

    return {
      status: "processed",
      tenantId,
      documentId,
      outboxId,
      result
    };
  }

  return {
    handleMessage
  };
}

module.exports = {
  createDocumentSqsWorkerService
};
