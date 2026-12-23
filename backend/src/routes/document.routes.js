"use strict";

const express = require("express");
const multer = require("multer");

const { HttpError } = require("../middleware/error-handler");
const documents = require("../repositories/document.repository");
const { uploadDocument, deleteDocument } = require("../services/ingestion/ingestion.service");

const router = express.Router();

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1 }
});

function receiveFile(req, res, next) {
  upload.single("file")(req, res, error => {
    if (error instanceof multer.MulterError) {
      return next(new HttpError(400, error.code === "LIMIT_FILE_SIZE" ? "File exceeds 10 MB" : "Invalid upload"));
    }

    next(error);
  });
}

function validateId(req, res, next) {
  if (!UUID.test(req.params.documentId)) return next(new HttpError(400, "Invalid document ID"));
  next();
}

// GET /api/documents
router.get("/", async (req, res) => {
  res.json({ success: true, documents: await documents.listDocuments() });
});

// POST /api/documents  (multipart field "file")
router.post("/", receiveFile, async (req, res) => {
  const document = await uploadDocument(req.file);
  res.status(202).json({ success: true, document });
});

// GET /api/documents/:documentId
router.get("/:documentId", validateId, async (req, res) => {
  const document = await documents.findDocument(req.params.documentId);
  if (!document) throw new HttpError(404, "Document not found");

  const safe = Object.fromEntries(
    Object.entries(document).filter(([key]) => documents.PUBLIC_FIELDS[key] === 1)
  );

  res.json({ success: true, document: safe });
});

// DELETE /api/documents/:documentId
router.delete("/:documentId", validateId, async (req, res) => {
  await deleteDocument(req.params.documentId);
  res.json({ success: true });
});

module.exports = router;
