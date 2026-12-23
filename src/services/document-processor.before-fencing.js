const crypto = require("node:crypto");
const {
  GetObjectCommand
} = require("@aws-sdk/client-s3");

const { s3 } = require("../config/s3");
const { extractDocument } = require("./document-extractor");
const { splitText } = require("./text-chunker");
const { embedTexts } = require("../providers/embedding.provider");
const { replaceDocumentChunks } =
  require("../repositories/chunk.repository");

const {
  getDocument,
  startDocumentProcessing,
  completeDocumentProcessing,
  failDocumentProcessing
} = require("../repositories/document.repository");

const { saveAuditEvent } =
  require("../repositories/audit.repository");

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_CHUNKS = 1000;
const BATCH_SIZE = 8;

async function processDocument({
  tenantId,
  documentId,
  requestId
}) {
  const start = Date.now();

  const audit = async (event, status, details = {}) => {
    await saveAuditEvent({
      tenantId,
      requestId,
      event,
      provider: "rag",
      model: process.env.EMBEDDING_MODEL,
      status,
      durationMs: Date.now() - start,
      details: { documentId, ...details }
    });
  };

  const document = await getDocument(tenantId, documentId);

  if (!document || !document.s3Key) {
    throw new Error("DOCUMENT_NOT_FOUND_OR_NOT_UPLOADED");
  }

  if (
    !["uploaded", "processing_failed"].includes(document.status)
  ) {
    throw new Error("DOCUMENT_NOT_READY_FOR_PROCESSING");
  }

  // Persist the start event before processing.
  await audit("DOCUMENT_PROCESSING_STARTED", "started");

  const claimed = await startDocumentProcessing(
    tenantId,
    documentId
  );

  if (!claimed) {
    throw new Error("DOCUMENT_PROCESSING_ALREADY_STARTED");
  }

  try {
    const response = await s3.send(
      new GetObjectCommand({
        Bucket: document.s3Bucket,
        Key: document.s3Key,
        ...(document.s3VersionId
          ? { VersionId: document.s3VersionId }
          : {})
      })
    );

    if (
      response.ContentLength &&
      response.ContentLength > MAX_SOURCE_BYTES
    ) {
      throw new Error("DOCUMENT_TOO_LARGE");
    }

    const bytes = await response.Body.transformToByteArray();

    if (bytes.length > MAX_SOURCE_BYTES) {
      throw new Error("DOCUMENT_TOO_LARGE");
    }

    const buffer = Buffer.from(bytes);

    const checksum = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    if (
      !document.checksumSha256 ||
      checksum !== document.checksumSha256
    ) {
      throw new Error("DOCUMENT_CHECKSUM_MISMATCH");
    }

    const pages = await extractDocument(
      buffer,
      document.contentType
    );

    await audit("DOCUMENT_TEXT_EXTRACTED", "success", {
      pageCount: pages.length
    });

    const chunks = splitText(
      pages,
      Number(process.env.RAG_CHUNK_SIZE || 1000),
      Number(process.env.RAG_CHUNK_OVERLAP || 150)
    );

    if (!chunks.length || chunks.length > MAX_CHUNKS) {
      throw new Error("INVALID_CHUNK_COUNT");
    }

    await audit("DOCUMENT_CHUNKS_CREATED", "success", {
      chunkCount: chunks.length
    });

    const embeddedChunks = [];
    let dimensions = null;
    let embeddingModel = null;

    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batch = chunks.slice(i, i + BATCH_SIZE);

      const embedded = await embedTexts(
        batch.map(chunk => chunk.text)
      );

      if (dimensions && dimensions !== embedded.dimensions) {
        throw new Error("INCONSISTENT_EMBEDDING_DIMENSIONS");
      }

      dimensions = embedded.dimensions;
      embeddingModel = embedded.model;

      batch.forEach((chunk, index) => {
        embeddedChunks.push({
          ...chunk,
          embedding: embedded.vectors[index]
        });
      });
    }

    await audit("DOCUMENT_EMBEDDINGS_GENERATED", "success", {
      provider: "ollama",
      embeddingModel,
      dimensions,
      chunkCount: embeddedChunks.length
    });

    await replaceDocumentChunks({
      tenantId,
      documentId,
      chunks: embeddedChunks,
      embeddingModel,
      dimensions
    });

    await audit("DOCUMENT_CHUNKS_STORED", "success", {
      chunkCount: embeddedChunks.length
    });

    await completeDocumentProcessing({
      tenantId,
      documentId,
      chunkCount: embeddedChunks.length,
      embeddingModel,
      dimensions
    });

    await audit("DOCUMENT_PROCESSING_COMPLETED", "success", {
      chunkCount: embeddedChunks.length,
      embeddingModel,
      dimensions
    });

    return {
      document_id: documentId,
      status: "processed",
      page_count: pages.length,
      chunk_count: embeddedChunks.length,
      embedding_model: embeddingModel,
      embedding_dimensions: dimensions,
      processing_time_ms: Date.now() - start
    };

  } catch (error) {
    try {
      await failDocumentProcessing({
        tenantId,
        documentId,
        reason: error.name
      });

      await audit("DOCUMENT_PROCESSING_FAILED", "failed", {
        errorType: error.name
      });
    } catch (auditError) {
      console.error("Processing failure audit error", {
        request_id: requestId,
        error_type: auditError.name
      });
    }

    throw error;
  }
}

module.exports = { processDocument };
