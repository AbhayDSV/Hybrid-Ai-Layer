
const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were",
  "be", "been", "being", "to", "of", "in",
  "on", "at", "for", "from", "by", "with",
  "and", "or", "as", "that", "this", "these",
  "those", "it", "its", "their", "they",
  "what", "which", "who", "how", "many",
  "much", "does", "do", "did", "has",
  "have", "had", "can", "may", "must",
  "will", "would", "should", "could",
  "per", "each", "every", "according",
  "document", "policy", "states"
]);

function normalizeWords(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .match(/[a-z][a-z0-9]*/g)
      ?.filter(word =>
        word.length >= 3 &&
        !STOP_WORDS.has(word)
      ) || []
  );
}

function extractNumbers(text) {
  // Match standalone integer / decimal / grouped numbers.
  const matches = String(text).match(
    /(?<![\w.])\d+(?:,\d{3})*(?:\.\d+)?(?![\w.])/g
  ) || [];

  return [...new Set(matches.map(value =>
    value.replace(/,/g, "")
  ))];
}

function getEvidenceMap(ragContext) {
  const map = new Map();

  if (
    !ragContext ||
    typeof ragContext.context !== "string" ||
    !Array.isArray(ragContext.citations)
  ) {
    throw new Error("INVALID_RAG_CONTEXT");
  }

  const authorizedIds = new Set();

  for (const citation of ragContext.citations) {
    if (
      !citation ||
      typeof citation.source_id !== "string" ||
      authorizedIds.has(citation.source_id)
    ) {
      throw new Error("INVALID_RAG_CITATIONS");
    }

    authorizedIds.add(citation.source_id);
  }

  // The context builder serializes one JSON evidence record
  // per line. Parse those records, not model-generated text.
  const lines = ragContext.context
    .split("\n")
    .filter(line => line.trim());

  for (const line of lines) {
    const record = JSON.parse(line);

    if (
      typeof record.source_id !== "string" ||
      typeof record.text !== "string" ||
      !authorizedIds.has(record.source_id) ||
      map.has(record.source_id)
    ) {
      throw new Error("INVALID_RAG_EVIDENCE_RECORD");
    }

    map.set(record.source_id, record.text);
  }

  // Reject missing source records or mismatched source lists.
  if (map.size !== authorizedIds.size) {
    throw new Error("RAG_CONTEXT_SOURCE_MISMATCH");
  }

  return map;
}

function evaluateGrounding(answerResult, ragContext, options = {}) {
  const { checkNumbers = true } = options;

  function reject(reason, details = {}) {
    return {
      passed: false,
      verified: false,
      reason,
      ...details
    };
  }

  if (!answerResult || answerResult.sufficient !== true) {
    return reject("MODEL_REPORTED_INSUFFICIENT");
  }

  const answer = answerResult.answer;

  if (typeof answer !== "string" || !answer.trim()) {
    return reject("EMPTY_GROUNDED_ANSWER");
  }

  const sourceIds = answerResult.sourceIds;

  if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
    return reject("MISSING_SOURCE_CITATIONS");
  }

  if (!sourceIds.every(id => typeof id === "string")) {
    return reject("INVALID_SOURCE_IDS");
  }

  let evidence;

  try {
    evidence = getEvidenceMap(ragContext);
  } catch {
    return reject("INVALID_RAG_CONTEXT");
  }

  const uniqueIds = [...new Set(sourceIds)];

  const unknownIds = uniqueIds.filter(
    id => !evidence.has(id)
  );

  if (unknownIds.length > 0) {
    return reject("UNAUTHORIZED_SOURCE_REFERENCE", {
      invalidSourceIds: unknownIds
    });
  }

  // Evaluate ONLY evidence the model actually cited.
  const citedEvidence = uniqueIds
    .map(id => evidence.get(id))
    .join("\n");

  const evidenceWords = normalizeWords(citedEvidence);
  const answerWords = normalizeWords(answer);

  const overlappingWords = [...answerWords].filter(
  word => evidenceWords.has(word)
);

// A purely numeric answer can be supported by numeric
// evidence even when there are no overlapping words.
const numericOnlyAnswer =
  /^\s*\d+(?:,\d{3})*(?:\.\d+)?\s*$/.test(answer);

if (
  overlappingWords.length === 0 &&
  !numericOnlyAnswer
) {
  return reject("NO_LEXICAL_EVIDENCE_OVERLAP");
}

  // Detect unsupported exact numeric values.
  // This can flag fabricated entitlements, dates or amounts.
  const answerNumbers = extractNumbers(answer);
  const evidenceNumbers = new Set(
    extractNumbers(citedEvidence)
  );

  const unsupportedNumbers = checkNumbers
    ? answerNumbers.filter(
        number => !evidenceNumbers.has(number)
      )
    : [];

  if (unsupportedNumbers.length > 0) {
    return reject("UNSUPPORTED_NUMERIC_CLAIMS", {
      unsupportedNumbers
    });
  }

  return {
    passed: true,
    verified: false,
    reason: "PRELIMINARY_GROUNDING_CHECKS_PASSED",
    sourceIds: uniqueIds,
    checks: {
      citationsAuthorized: true,
      lexicalOverlap: true,
      numericClaimsMatched: true,
      semanticEntailmentVerified: false
    }
  };
}

module.exports = {
  evaluateGrounding
};

