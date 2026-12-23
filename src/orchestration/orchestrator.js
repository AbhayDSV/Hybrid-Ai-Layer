
const crypto = require("node:crypto");

const { generateLocal } =
  require("../providers/ollama.provider");

const { generateCloud } =
  require("../providers/bedrock.provider");

const { evaluateLocalAnswer } =
  require("./answer-evaluator");

const { evaluateGrounding } =
  require("./grounding-evaluator");

const { saveAuditEvent } =
  require("../repositories/audit.repository");


function resolveCitations(sourceIds, ragContext) {
  if (!ragContext) return [];

  const allowed = new Map(
    ragContext.citations.map(c => [c.source_id, c])
  );

  return [...new Set(sourceIds || [])].map(id => {
    const citation = allowed.get(id);

    if (!citation) {
      throw new Error("INVALID_SOURCE_REFERENCE");
    }

    return citation;
  });
}

async function orchestrate(query, requestId, options = {}) {
  const start = Date.now();

  const {
    mode = "general",
    ragContext = null,
    authContext = null,
    requiresVerification = false,
    // Callers may forbid cloud escalation for a single attempt,
    // e.g. a speculative RAG attempt before a general answer.
    allowCloud = true
  } = options;

  if (
    !authContext?.tenantId ||
    !authContext?.actorId ||
    !Array.isArray(authContext.permissions)
  ) {
    throw new Error("AUTH_CONTEXT_REQUIRED");
  }

  if (!["general", "rag", "mail"].includes(mode)) {
    throw new Error("INVALID_ORCHESTRATION_MODE");
  }

  // "rag" and "mail" are both evidence-grounded modes and share
  // the grounding pipeline; only the evidence source differs.
  const isRag = mode !== "general";
  const isMail = mode === "mail";
  const evidenceOptions = {
    ragContext,
    evidenceType: isMail ? "email" : "documents"
  };

  // Email summaries restate dates and counts in many formats,
  // so exact numeric matching is only enforced for documents.
  const groundingOptions = { checkNumbers: !isMail };

  if (
    mode === "rag" &&
    !authContext.permissions.includes("documents:read")
  ) {
    throw new Error("DOCUMENT_PERMISSION_DENIED");
  }

  if (
    isMail &&
    !authContext.permissions.includes("zoho:mail:read")
  ) {
    throw new Error("MAIL_PERMISSION_DENIED");
  }

  if (
    isRag &&
    (
      !ragContext?.hasEvidence ||
      !ragContext?.citations?.length ||
      !ragContext?.context
    )
  ) {
    throw new Error("RAG_EVIDENCE_REQUIRED");
  }

  if (!isRag && ragContext !== null) {
    throw new Error("UNEXPECTED_RAG_CONTEXT");
  }

  const tenantId = authContext.tenantId;
const normalizedQuery = query;
  const attempts = [];
  let fallbackReason = null;

  const queryFingerprint = crypto
    .createHmac(
      "sha256",
      process.env.AUDIT_HMAC_KEY || process.env.API_KEY
    )
    .update(query)
    .digest("hex");

  async function log(event, status, details = {}, provider = "orchestrator", model = null) {
    await saveAuditEvent({
      tenantId,
      requestId,
      event,
      provider,
      model,
      status,
      durationMs: Date.now() - start,
      details
    });
  }

  async function complete(payload) {
    const duration = Date.now() - start;

    await log("QUERY_COMPLETED",
      payload.success ? "success" : "failed",
      {
        mode,
        finalProvider: payload.provider,
        escalated: payload.escalated,
        attemptCount: attempts.length,
        fallbackReason
      }
    );

    return {
      ...payload,
      request_id: requestId,
      mode,
      attempts,
      processing_time_ms: duration
    };
  }

  await log("QUERY_RECEIVED", "accepted", {
  actorId: authContext.actorId,
  mode,
  queryFingerprint,
  evidenceCount: ragContext?.evidenceCount || 0
});

  // 1. Local Ollama always gets the first inference attempt.
  const localStart = Date.now();

  await log("MODEL_INFERENCE_STARTED", "started", {
    attempt: 1,
    mode
  }, "ollama", process.env.LOCAL_MODEL);

  try {
    const local = await generateLocal(
      normalizedQuery,
      isRag ? evidenceOptions : {}
    );

  const evaluation = isRag
  ? evaluateGrounding(local, ragContext, groundingOptions)
  : evaluateLocalAnswer(local, {
      requiresEvidence: false,
      evidenceCount: 0,
      requiresVerification
    });

let citations = [];

if (isRag && evaluation.passed) {
  citations = resolveCitations(
    evaluation.sourceIds,
    ragContext
  );
}

    const localDuration = Date.now() - localStart;

    attempts.push({
      provider: "ollama",
      model: local.model,
      status: evaluation.passed ? "accepted" : "insufficient",
      duration_ms: localDuration
    });

    await log("MODEL_INFERENCE_COMPLETED", "success", {
      attempt: 1,
      durationMs: localDuration
    }, "ollama", local.model);

    await log(
  "ANSWER_EVALUATED",
  evaluation.passed ? "accepted" : "rejected",
  {
    reason: evaluation.reason,
    citedSources: citations.map(c => c.source_id),
    factualVerification: false,
    evaluationMethod: isRag
      ? "preliminary_rag_grounding"
      : "basic_general_validation",
    groundingChecks: isRag
      ? evaluation.checks || null
      : null
  },
  "ollama",
  local.model
);

    if (evaluation.passed) {
      return await complete({
        success: true,
        answer: local.answer,
        provider: "ollama",
        model: local.model,
        citations,
        escalated: false
      });
    }

    fallbackReason = evaluation.reason;

 } catch (error) {
  if (
    error?.code === "AUDIT_WRITE_FAILED" ||
    error?.message === "AUDIT_WRITE_FAILED"
  ) {
    throw error;
  }

  fallbackReason = "LOCAL_INFERENCE_FAILED";

    const duration = Date.now() - localStart;

    attempts.push({
      provider: "ollama",
      model: process.env.LOCAL_MODEL,
      status: "failed",
      duration_ms: duration
    });

    await log("MODEL_INFERENCE_FAILED", "failed", {
      attempt: 1,
      errorType: error.name,
      durationMs: duration
    }, "ollama", process.env.LOCAL_MODEL);
  }

  // 2. Check cloud permission before passing any evidence.
  const cloudEnabled =
    process.env.CLOUD_FALLBACK_ENABLED === "true";

  // Each evidence source has its own cloud permission.
  const ragCloudEnabled = isMail
    ? process.env.MAIL_CLOUD_FALLBACK_ENABLED === "true"
    : process.env.RAG_CLOUD_FALLBACK_ENABLED === "true";

  const cloudAllowed =
    allowCloud &&
    cloudEnabled &&
    Boolean(process.env.BEDROCK_MODEL_ID) &&
    (!isRag || ragCloudEnabled);

  if (!cloudAllowed) {
    await log("CLOUD_FALLBACK_DENIED", "denied", {
      mode,
      reason: !allowCloud
        ? "CLOUD_NOT_REQUESTED"
        : isRag && !ragCloudEnabled
          ? (isMail
              ? "MAIL_CLOUD_NOT_AUTHORIZED"
              : "RAG_CLOUD_NOT_AUTHORIZED")
          : "CLOUD_DISABLED_OR_UNCONFIGURED"
    });

    return complete({
      success: false,
      answer: "A sufficiently supported local answer is unavailable.",
      provider: "none",
      model: null,
      citations: [],
      escalated: false,
      fallback_reason: fallbackReason
    });
  }

  await log("CLOUD_FALLBACK_APPROVED", "approved", {
    mode,
    reason: fallbackReason,
    evidenceCount: ragContext?.evidenceCount || 0
  }, "amazon-bedrock", process.env.BEDROCK_MODEL_ID);

  // 3. Invoke Bedrock with the identical approved RAG context.
  const cloudStart = Date.now();

  await log("MODEL_INFERENCE_STARTED", "started", {
    attempt: 2,
    mode
  }, "amazon-bedrock", process.env.BEDROCK_MODEL_ID);

  let cloud;

  try {
    cloud = await generateCloud(
      normalizedQuery,
      isRag ? evidenceOptions : {}
    );
  } catch (error) {
    const duration = Date.now() - cloudStart;

    attempts.push({
      provider: "amazon-bedrock",
      model: process.env.BEDROCK_MODEL_ID,
      status: "failed",
      duration_ms: duration
    });

    await log("MODEL_INFERENCE_FAILED", "failed", {
      attempt: 2,
      errorType: error.name,
      durationMs: duration
    }, "amazon-bedrock", process.env.BEDROCK_MODEL_ID);

    return complete({
      success: false,
      answer: "Cloud inference could not complete the request.",
      provider: "none",
      model: null,
      citations: [],
      escalated: true,
      fallback_reason: fallbackReason
    });
  }

  const cloudDuration = Date.now() - cloudStart;

  attempts.push({
    provider: "amazon-bedrock",
    model: cloud.model,
    status: "completed",
    duration_ms: cloudDuration
  });

  await log("MODEL_INFERENCE_COMPLETED", "success", {
    attempt: 2,
    durationMs: cloudDuration,
    inputTokens: cloud.usage?.input_tokens,
    outputTokens: cloud.usage?.output_tokens
  }, "amazon-bedrock", cloud.model);

  // if (isRag && (
  //   cloud.sufficient !== true ||
  //   !cloud.answer?.trim() ||
  //   !cloud.sourceIds?.length
  // )) {
  //   await log("ANSWER_EVALUATED", "rejected", {
  //     reason: "CLOUD_RAG_ANSWER_INSUFFICIENT"
  //   }, "amazon-bedrock", cloud.model);

  //   return complete({
  //     success: false,
  //     answer: "The retrieved documents did not support a complete answer.",
  //     provider: "none",
  //     model: null,
  //     citations: [],
  //     escalated: true,
  //     fallback_reason: fallbackReason
  //   });
  // }

  // const citations = isRag
  //   ? resolveCitations(cloud.sourceIds, ragContext)
  //   : [];

  const cloudEvaluation = isRag
  ? evaluateGrounding(cloud, ragContext, groundingOptions)
  : {
      passed: Boolean(cloud.answer?.trim()),
      reason: cloud.answer?.trim()
        ? "CLOUD_RESPONSE_RECEIVED"
        : "EMPTY_CLOUD_RESPONSE",
      verified: false,
      sourceIds: []
    };

const citations = cloudEvaluation.passed && isRag
  ? resolveCitations(
      cloudEvaluation.sourceIds,
      ragContext
    )
  : [];

//   await log("ANSWER_EVALUATED", "accepted", {
//     reason: isRag
//       ? "BASIC_CITATION_VALIDATION_PASSED"
//       : "CLOUD_RESPONSE_RECEIVED",
//     citedSources: citations.map(c => c.source_id),
//     factualVerification: false
//   }, "amazon-bedrock", cloud.model);

//   return complete({
//     success: true,
//     answer: cloud.answer,
//     provider: "amazon-bedrock",
//     model: cloud.model,
//     citations,
//     escalated: true,
//     fallback_reason: fallbackReason
//   });
// }

await log(
  "ANSWER_EVALUATED",
  cloudEvaluation.passed ? "accepted" : "rejected",
  {
    reason: cloudEvaluation.reason,
    citedSources: citations.map(c => c.source_id),
    factualVerification: false,
    evaluationMethod: isRag
      ? "preliminary_rag_grounding"
      : "basic_cloud_validation",
    groundingChecks: isRag
      ? cloudEvaluation.checks || null
      : null
  },
  "amazon-bedrock",
  cloud.model
);

if (!cloudEvaluation.passed) {
  return await complete({
    success: false,
    answer:
      "The available information does not support a reliable answer.",
    provider: "none",
    model: null,
    citations: [],
    escalated: true,
    fallback_reason: cloudEvaluation.reason
  });
}

return await complete({
  success: true,
  answer: cloud.answer,
  provider: "amazon-bedrock",
  model: cloud.model,
  citations,
  escalated: true,
  fallback_reason: fallbackReason
});
}

module.exports = { orchestrate };
