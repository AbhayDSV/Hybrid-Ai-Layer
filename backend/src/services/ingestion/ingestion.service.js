"use strict";

// Ingestion pipeline: validate -> store original -> extract -> chunk -> embed -> save.

const crypto = require("node:crypto");
const path = require("node:path");

const config = require("../../config/env");
const { HttpError } = require("../../middleware/error-handler");
const documents = require("../../repositories/document.repository");
const chunks = require("../../repositories/chunk.repository");
const storage = require("../storage/s3.storage");
const { extractDocument } = require("./extractor");
const { splitText } = require("./chunker");
const { embedTexts } = require("../llm/embedding.provider");

const FILE_TYPES = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};

const MAX_CHUNKS = 1000;
const EMBED_BATCH_SIZE = 8;

async function validateFile(file) {
  if (!file?.buffer?.length) {
    throw new HttpError(400, "A non-empty PDF or DOCX file is required");
  }

  const extension = path.extname(file.originalname).toLowerCase();
  const contentType = FILE_TYPES[extension];

  if (!contentType) {
    throw new HttpError(400, "Only PDF and DOCX files are supported");
  }

  // Check the real file signature, not just the extension.
  const { fileTypeFromBuffer } = await import("file-type");
  const detected = await fileTypeFromBuffer(file.buffer);

  if (detected?.mime !== contentType) {
    throw new HttpError(400, "File contents do not match its extension");
  }

  return { extension, contentType };
}

async function embedChunks(textChunks) {
  const embedded = [];
  let dimensions = null;
  let model = null;

  for (let i = 0; i < textChunks.length; i += EMBED_BATCH_SIZE) {
    const batch = textChunks.slice(i, i + EMBED_BATCH_SIZE);
    const result = await embedTexts(batch.map(chunk => chunk.text));

    if (dimensions !== null && dimensions !== result.dimensions) {
      throw new Error("Embedding dimensions changed during processing");
    }

    dimensions = result.dimensions;
    model = result.model;

    batch.forEach((chunk, index) => {
      embedded.push({ ...chunk, embedding: result.vectors[index] });
    });
  }

  return { embedded, dimensions, model };
}

// Runs after the upload response is sent.
async function processDocument(document, buffer) {
  const { documentId } = document;
  const startedAt = Date.now();

  try {
    const pages = await extractDocument(buffer, document.contentType);
    const textChunks = splitText(pages, config.rag.chunkSize, config.rag.chunkOverlap);

    if (!textChunks.length) throw new Error("No text could be extracted");
    if (textChunks.length > MAX_CHUNKS) throw new Error("Document is too large to index");

    const { embedded, dimensions, model } = await embedChunks(textChunks);

    await chunks.replaceChunks(documentId, embedded, { embeddingModel: model, dimensions });

    await documents.markProcessed(documentId, {
      pageCount: pages.length,
      chunkCount: embedded.length,
      embeddingModel: model,
      dimensions
    });

    console.log("Document processed", {
      document_id: documentId,
      chunks: embedded.length,
      duration_ms: Date.now() - startedAt
    });
  } catch (error) {
    console.error("Document processing failed", { document_id: documentId, error: error.message });

    await chunks.deleteChunks(documentId).catch(() => {});
    await documents.markFailed(documentId, publicProcessingError(error)).catch(() => {});
  }
}

// Map internal error codes to messages shown in the UI.
function publicProcessingError(error) {
  const messages = {
    NO_EXTRACTABLE_TEXT: "No text found. Scanned PDFs need OCR before upload.",
    PDF_PAGE_LIMIT_EXCEEDED: "The PDF has too many pages (limit 150).",
    DOCUMENT_TEXT_LIMIT_EXCEEDED: "The document has too much text to index."
  };

  if (messages[error.message]) return messages[error.message];
  if (/EMBEDDING|fetch failed/i.test(error.message)) return "The embedding model is unavailable. Check that Ollama is running.";
  return "Processing failed. Try uploading the file again.";
}

async function uploadDocument(file) {
  const { extension, contentType } = await validateFile(file);

  const document = await documents.createDocument({
    originalName: path.basename(file.originalname),
    contentType,
    sizeBytes: file.size,
    checksum: crypto.createHash("sha256").update(file.buffer).digest("hex")
  });

  try {
    const storageKey = await storage.saveOriginal({
      documentId: document.documentId,
      buffer: file.buffer,
      contentType,
      extension
    });

    if (storageKey) await documents.updateDocument(document.documentId, { storageKey });
  } catch (error) {
    await documents.markFailed(document.documentId, "The file could not be stored.");
    throw error;
  }

  // Process in the background; the client polls the document status.
  setImmediate(() => processDocument(document, file.buffer));

  return {
    documentId: document.documentId,
    originalName: document.originalName,
    sizeBytes: document.sizeBytes,
    status: document.status,
    createdAt: document.createdAt
  };
}

async function deleteDocument(documentId) {
  const document = await documents.findDocument(documentId);

  if (!document) throw new HttpError(404, "Document not found");
  if (document.status === "processing") throw new HttpError(409, "The document is still processing");

  // Hide the document from answers first, then clean up its data.
  await documents.markDeleted(documentId);
  await chunks.deleteChunks(documentId);

  await storage.deleteOriginal(document.storageKey).catch(error => {
    console.error("Original file cleanup failed", { document_id: documentId, error: error.message });
  });
}

module.exports = { uploadDocument, deleteDocument };
