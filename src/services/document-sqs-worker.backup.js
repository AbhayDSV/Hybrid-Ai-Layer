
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

  async function handleMessage(message) {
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

    // Always retrieve the document using the tenant
    // identity carried in the queue message.
    const document = await getDocumentFn(
      tenantId,
      documentId
    );

    if (!document) {
      throw new Error("WORKER_DOCUMENT_NOT_FOUND");
    }

    if (
      document.tenantId !== tenantId ||
      document.documentId !== documentId
    ) {
      throw new Error("WORKER_DOCUMENT_IDENTITY_MISMATCH");
    }

    if (
      !document.checksumSha256 ||
      document.checksumSha256.toLowerCase() !==
        documentChecksum.toLowerCase()
    ) {
      throw new Error("WORKER_DOCUMENT_CHECKSUM_MISMATCH");
    }

    // Standard SQS queues may deliver the same
    // message more than once.
    //
    // A completed document must not be processed
    // again merely because a message was redelivered.
    if (document.status === "processed") {
      return {
        status: "already_processed",
        tenantId,
        documentId,
        outboxId
      };
    }

    // Do not start a second concurrent execution.
    // Leave the message eligible for controlled retry.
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

    // Reuse the existing S3 -> extraction ->
    // chunking -> embeddings -> MongoDB pipeline.
    //
    // processDocument performs its own atomic
    // processing-state transition.
    const result = await processDocumentFn({
      tenantId,
      documentId,
      requestId
    });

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

