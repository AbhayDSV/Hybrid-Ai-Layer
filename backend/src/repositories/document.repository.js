"use strict";

const crypto = require("node:crypto");
const { getDatabase } = require("../config/database");

// Document lifecycle: processing -> processed | failed
const collection = () => getDatabase().collection("documents");

// Fields safe to send to the client.
const PUBLIC_FIELDS = {
  _id: 0,
  documentId: 1,
  originalName: 1,
  contentType: 1,
  sizeBytes: 1,
  status: 1,
  pageCount: 1,
  chunkCount: 1,
  error: 1,
  createdAt: 1,
  processedAt: 1
};

async function createDocument({ originalName, contentType, sizeBytes, checksum }) {
  const now = new Date();

  const document = {
    documentId: crypto.randomUUID(),
    originalName,
    contentType,
    sizeBytes,
    checksumSha256: checksum,
    storageKey: null,
    status: "processing",
    createdAt: now,
    updatedAt: now
  };

  await collection().insertOne(document);
  return document;
}

function findDocument(documentId) {
  return collection().findOne({ documentId, status: { $ne: "deleted" } });
}

function findDocumentsByIds(documentIds) {
  return collection()
    .find({ documentId: { $in: documentIds } }, { projection: { documentId: 1, originalName: 1, status: 1, embeddingModel: 1 } })
    .toArray();
}

function listDocuments(limit = 100) {
  return collection()
    .find({ status: { $ne: "deleted" } }, { projection: PUBLIC_FIELDS })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
}

function updateDocument(documentId, fields) {
  return collection().updateOne(
    { documentId },
    { $set: { ...fields, updatedAt: new Date() } }
  );
}

function markProcessed(documentId, { pageCount, chunkCount, embeddingModel, dimensions }) {
  return updateDocument(documentId, {
    status: "processed",
    pageCount,
    chunkCount,
    embeddingModel,
    dimensions,
    error: null,
    processedAt: new Date()
  });
}

function markFailed(documentId, error) {
  return updateDocument(documentId, { status: "failed", error });
}

function markDeleted(documentId) {
  return updateDocument(documentId, { status: "deleted" });
}

// Processing runs inside the API process, so a restart interrupts it.
async function failInterruptedProcessing() {
  const result = await collection().updateMany(
    { status: "processing" },
    { $set: { status: "failed", error: "Processing was interrupted. Upload the file again.", updatedAt: new Date() } }
  );

  return result.modifiedCount;
}

module.exports = {
  PUBLIC_FIELDS,
  createDocument,
  findDocument,
  findDocumentsByIds,
  listDocuments,
  updateDocument,
  markProcessed,
  markFailed,
  markDeleted,
  failInterruptedProcessing
};
