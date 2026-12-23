"use strict";

const express = require("express");

const { HttpError } = require("../middleware/error-handler");
const { answerQuestion } = require("../services/chat/chat.service");

const router = express.Router();

const MODES = ["auto", "rag", "general"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/chat
// Body: { "query": "...", "mode": "auto" | "rag" | "general", "document_id": "<uuid>" }
router.post("/", async (req, res) => {
  const { query, mode = "auto", document_id: documentId = null } = req.body || {};

  if (typeof query !== "string" || !query.trim() || query.length > 4000) {
    throw new HttpError(400, "query must be a non-empty string of at most 4000 characters");
  }

  if (!MODES.includes(mode)) {
    throw new HttpError(400, `mode must be one of: ${MODES.join(", ")}`);
  }

  if (documentId !== null && (typeof documentId !== "string" || !UUID.test(documentId))) {
    throw new HttpError(400, "document_id must be a document ID");
  }

  if (documentId && mode === "general") {
    throw new HttpError(400, "A document question cannot use general mode");
  }

  const result = await answerQuestion({ query: query.trim(), mode, documentId });

  res.json({ request_id: req.requestId, ...result });
});

module.exports = router;
