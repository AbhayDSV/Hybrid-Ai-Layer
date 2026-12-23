const express = require("express");
const crypto = require("node:crypto");

const authenticate = require("../middleware/authenticate");
const tenantContext = require("../middleware/tenant-context");

const { orchestrate } =
  require("../orchestration/orchestrator");

const { prepareRagContext } =
  require("../services/rag-context.service");

const { saveAuditEvent } =
  require("../repositories/audit.repository");

const router = express.Router();

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(authenticate);
router.use(tenantContext);

router.post("/chat", async (req, res) => {
  const requestId = req.requestId;

  const {
    query,
    mode = "auto",
    document_id = null,
    limit = 5
  } = req.body || {};

  // Validate all request parameters.
  if (
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 8000 ||
    !["auto", "general", "rag"].includes(mode) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10 ||
    (
      document_id !== null &&
      (
        typeof document_id !== "string" ||
        !UUID_PATTERN.test(document_id)
      )
    )
  ) {
    return res.status(400).json({
      success: false,
      request_id: requestId,
      error: "Invalid chat request"
    });
  }

  const normalizedQuery = query.trim();

  // Explicit document scope always requires RAG.
  // Do not allow general mode to bypass it.
  if (mode === "general" && document_id) {
    return res.status(400).json({
      success: false,
      request_id: requestId,
      error: "Document queries must use RAG mode"
    });
  }

  const selectedMode =
    mode === "auto"
      ? (document_id ? "rag" : "general")
      : mode;

  const { tenantId, actorId, permissions } = req.authContext;

  if (
    selectedMode === "rag" &&
    !permissions.includes("documents:read")
  ) {
    return res.status(403).json({
      success: false,
      request_id: requestId,
      error: "Document access denied"
    });
  }

  // Never log a raw question or API key.
  const queryHash = crypto
    .createHash("sha256")
    .update(normalizedQuery)
    .digest("hex");

  const audit = (event, status, details = {}) =>
    saveAuditEvent({
      tenantId,
      requestId,
      event,
      provider: "orchestrator",
      status,
      details
    });

  try {
    // Store the routing decision durably.
    await audit("CHAT_QUERY_ROUTED", "success", {
      actorId,
      mode: selectedMode,
      queryHash,
      documentId: document_id
    });

    // Existing general hybrid execution remains unchanged.
 if (selectedMode === "general") {
  const result = await orchestrate(
    normalizedQuery,
    requestId,
    {
      mode: "general",
      authContext: req.authContext,
      requiresVerification:
        process.env.GENERAL_VERIFICATION_MODE === "cloud"
    }
  );

  return res.status(result.success ? 200 : 502).json(result);
}

    // Retrieve evidence using the authenticated tenant.
    const ragContext = await prepareRagContext({
      query: normalizedQuery,
      tenantId,
      requestId,
      documentId: document_id,
      limit
    });

    await audit("CHAT_RAG_CONTEXT_PREPARED", "success", {
      evidenceCount: ragContext.evidenceCount,
      citationCount: ragContext.citations.length,
      embeddingModel: ragContext.embeddingModel
    });

    // Missing evidence must not become a hallucinated answer.
    if (!ragContext.hasEvidence) {
      await audit("CHAT_RAG_NO_EVIDENCE", "failed", {
        documentId: document_id
      });

      return res.status(200).json({
        success: false,
        request_id: requestId,
        answer: "No relevant information was found in the authorized documents.",
        provider: "none",
        escalated: false,
        mode: "rag",
        citations: [],
        evidence_count: 0
      });
    }

    // IMPORTANT:
    // This step verifies retrieval and audit integration.
    // Do not call Ollama without the retrieved evidence.
    // In Step 3.5.3, the orchestrator will receive
    // ragContext.context and ragContext.citations.

  // Execute Hybrid LLM using retrieved RAG context
const result = await orchestrate(
  normalizedQuery,
  requestId,
  {
    mode: "rag",
    ragContext,
    authContext: req.authContext
  }
);

return res.status(result.success ? 200 : 502).json(result);

 
} catch (error) {
  // Use a generic response for missing, inaccessible,
  // or unprocessed documents.
  const documentUnavailable =
    error?.message === "DOCUMENT_NOT_AVAILABLE";

  const httpStatus = documentUnavailable ? 404 : 503;

  const publicError = documentUnavailable
    ? "Document not found or unavailable"
    : "Chat request could not be completed";

  // Do not log raw questions, document evidence,
  // API keys, or third-party error messages.
  console.error("CHAT_ROUTE_ERROR", {
    request_id: requestId,
    error_type: error?.name || "Error",
    error_code: documentUnavailable
      ? "DOCUMENT_NOT_AVAILABLE"
      : "CHAT_EXECUTION_FAILED"
  });

  // Preserve persistent audit logging.
  try {
    await audit("CHAT_REQUEST_FAILED", "failed", {
      errorType: error?.name || "Error",
      errorCode: documentUnavailable
        ? "DOCUMENT_NOT_AVAILABLE"
        : "CHAT_EXECUTION_FAILED",
      mode: selectedMode,
      httpStatus
    });
  } catch (auditError) {
    console.error("CHAT_AUDIT_FAILURE", {
      request_id: requestId,
      error_type: auditError?.name || "Error"
    });
  }

  return res.status(httpStatus).json({
    success: false,
    request_id: requestId,
    error: publicError
  });
}

});

module.exports = router;

