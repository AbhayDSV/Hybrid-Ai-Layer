function evaluateLocalAnswer(result, options = {}) {
  const {
    requiresEvidence = false,
    evidenceCount = 0,
    requiresVerification = false
  } = options;

  if (!result || typeof result.answer !== "string") {
    return {
      passed: false,
      reason: "INVALID_RESPONSE",
      verified: false
    };
  }

  const answer = result.answer.trim();

  if (!answer) {
    return {
      passed: false,
      reason: "EMPTY_ANSWER",
      verified: false
    };
  }

  if (requiresEvidence && evidenceCount === 0) {
    return {
      passed: false,
      reason: "MISSING_EVIDENCE",
      verified: false
    };
  }

  if (result.sufficient !== true) {
    return {
      passed: false,
      reason: "MODEL_REPORTED_INSUFFICIENT",
      verified: false
    };
  }

  // If external verification is mandatory,
  // basic self-reported confidence is not enough.
  if (requiresVerification) {
    return {
      passed: false,
      reason: "FACTUAL_VERIFICATION_REQUIRED",
      verified: false
    };
  }

  return {
    passed: true,
    reason: requiresEvidence
      ? "BASIC_RAG_VALIDATION_PASSED"
      : "BASIC_GENERAL_VALIDATION_PASSED",
    verified: false
  };
}

module.exports = { evaluateLocalAnswer };