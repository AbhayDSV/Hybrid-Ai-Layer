const express = require("express");

const authenticate =
  require("../middleware/authenticate");

const tenantContext =
  require("../middleware/tenant-context");

const { retrieveContext } =
  require("../services/rag-retrieval.service");

const router = express.Router();

router.use(authenticate);
router.use(tenantContext);

router.post("/search", async (req, res) => {
  const { query, document_id } = req.body || {};

  const limit = req.body?.limit ?? 5;

  if (
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 8000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10 ||
    (
      document_id != null &&
      (
        typeof document_id !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(document_id)
      )
    )
  ) {
    return res.status(400).json({
      success: false,
      request_id: req.requestId,
      error: "Invalid RAG search request"
    });
  }

  if (!req.authContext.permissions.includes("documents:read")) {
    return res.status(403).json({
      success: false,
      request_id: req.requestId,
      error: "Forbidden"
    });
  }

  try {
    const result = await retrieveContext({
      query: query.trim(),
      tenantId: req.authContext.tenantId,
      requestId: req.requestId,
      limit,
      documentId: document_id || null
    });

    return res.status(200).json({
      success: true,
      ...result
    });

  } catch (error) {
    console.error("RAG retrieval error", {
      request_id: req.requestId,
      error_type: error.name
    });

    return res.status(503).json({
      success: false,
      request_id: req.requestId,
      error: "Document retrieval unavailable"
    });
  }
});

module.exports = router;
