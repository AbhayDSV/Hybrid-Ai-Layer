const { generateLocal } = require("../providers/ollama.provider");
const { generateCloud } = require("../providers/bedrock.provider");
const { evaluateLocalAnswer } = require("./answer-evaluator");
const { audit, queryHash } = require("../services/audit.service");

async function orchestrate(query, requestId, options = {}) {
    const startTime = Date.now();
  const attempts = [];
  let fallbackReason = null;

  audit("QUERY_RECEIVED", {
    request_id: requestId,
    query_hash: queryHash(query)
  });

  function logAttempt(event, data) {
    audit(event, {
      request_id: requestId,
      ...data
    });
  }

  function complete(result) {
    logAttempt("QUERY_COMPLETED", {
      final_provider: result.provider,
      status: result.success ? "success" : "failed",
      escalated: result.escalated,
      duration_ms: Date.now() - startTime
    });

    return {
      ...result,
      request_id: requestId,
      processing_time_ms: Date.now() - startTime,
      attempts
    };
  }

  // STEP 1: Always attempt local Ollama first.
  const localStart = Date.now();

  logAttempt("MODEL_INFERENCE_STARTED", {
    provider: "ollama",
    model: process.env.LOCAL_MODEL
  });

  try {
    const local = await generateLocal(query);
const evaluation = evaluateLocalAnswer(local, {
  requiresEvidence: options.requiresEvidence === true,
  evidenceCount: options.evidenceCount ?? 0,
  requiresVerification: options.requiresVerification === true
});
    attempts.push({
      provider: "ollama",
      model: local.model,
      status: evaluation.passed
        ? "accepted"
        : "insufficient",
      duration_ms: Date.now() - localStart
    });

    logAttempt("MODEL_INFERENCE_COMPLETED", {
      provider: "ollama",
      model: local.model,
      status: "success",
      duration_ms: Date.now() - localStart
    });

   logAttempt("ANSWER_EVALUATED", {
  provider: "ollama",
  status: evaluation.passed ? "accepted" : "rejected",
  reason: evaluation.reason,
  factually_verified: evaluation.verified === true,
  evaluation_method: "basic_structural_checks"
});

    if (evaluation.passed) {
      return complete({
        success: true,
        answer: local.answer,
        provider: "ollama",
        model: local.model,
        escalated: false
      });
    }

    fallbackReason = evaluation.reason;

  } catch (error) {
    fallbackReason = "LOCAL_INFERENCE_FAILED";

    attempts.push({
      provider: "ollama",
      model: process.env.LOCAL_MODEL,
      status: "failed",
      duration_ms: Date.now() - localStart
    });

    logAttempt("MODEL_INFERENCE_FAILED", {
      provider: "ollama",
      model: process.env.LOCAL_MODEL,
      status: "failed",
      error_type: error.name,
      duration_ms: Date.now() - localStart
    });
  }

  // STEP 2: Check server-side cloud authorization.
  const cloudEnabled =
    process.env.CLOUD_FALLBACK_ENABLED === "true";

  const modelConfigured =
    Boolean(process.env.BEDROCK_MODEL_ID);

  if (!cloudEnabled || !modelConfigured) {
    logAttempt("CLOUD_FALLBACK_DENIED", {
      provider: "amazon-bedrock",
      reason: !cloudEnabled
        ? "CLOUD_DISABLED"
        : "MODEL_NOT_CONFIGURED"
    });

    return complete({
      success: false,
      answer: "A verified local answer is unavailable.",
      provider: "none",
      model: null,
      escalated: false,
      fallback_reason: fallbackReason
    });
  }

  // STEP 3: Escalate to Amazon Bedrock.
  logAttempt("CLOUD_FALLBACK_APPROVED", {
    provider: "amazon-bedrock",
    reason: fallbackReason
  });

  const cloudStart = Date.now();

  logAttempt("MODEL_INFERENCE_STARTED", {
    provider: "amazon-bedrock",
    model: process.env.BEDROCK_MODEL_ID
  });

  try {
    const cloud = await generateCloud(query);

    attempts.push({
      provider: "amazon-bedrock",
      model: cloud.model,
      status: "completed",
      duration_ms: Date.now() - cloudStart
    });

    logAttempt("MODEL_INFERENCE_COMPLETED", {
      provider: "amazon-bedrock",
      model: cloud.model,
      status: "success",
      duration_ms: Date.now() - cloudStart,
      input_tokens: cloud.usage.input_tokens,
      output_tokens: cloud.usage.output_tokens
    });

    return complete({
      success: true,
      answer: cloud.answer,
      provider: "amazon-bedrock",
      model: cloud.model,
      escalated: true,
      fallback_reason: fallbackReason
    });

  } catch (error) {

    console.error("BEDROCK_INVOCATION_ERROR", {
  request_id: requestId,
  model: process.env.BEDROCK_MODEL_ID,
  region: process.env.AWS_REGION,
  error_name: error.name,
  error_message: error.message,
  http_status: error.$metadata?.httpStatusCode,
  aws_request_id: error.$metadata?.requestId
});
    attempts.push({
      provider: "amazon-bedrock",
      model: process.env.BEDROCK_MODEL_ID,
      status: "failed",
      duration_ms: Date.now() - cloudStart
    });

    logAttempt("MODEL_INFERENCE_FAILED", {
      provider: "amazon-bedrock",
      model: process.env.BEDROCK_MODEL_ID,
      status: "failed",
      error_type: error.name,
      duration_ms: Date.now() - cloudStart
    });

    return complete({
      success: false,
      answer: "Both model attempts failed to provide a verified answer.",
      provider: "none",
      model: null,
      escalated: true,
      fallback_reason: fallbackReason
    });
  }
}

module.exports = { orchestrate };