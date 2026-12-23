"use strict";

// Answers a question.
//
// Routing ("mode"):
//   auto    - search the documents first; if they hold no supported
//             answer, answer from general knowledge
//   rag     - documents only; never fall back to general knowledge
//   general - general knowledge only
//
// Every answer is hybrid: the local model (Ollama) answers first and the
// cloud model (Bedrock) is used only if the local answer is not good
// enough and cloud fallback is enabled.

const config = require("../../config/env");
const { prepareRagContext } = require("../rag/context-builder");
const { generateLocal } = require("../llm/ollama.provider");
const { generateCloud } = require("../llm/bedrock.provider");
const { evaluateGrounding } = require("./grounding");

const NOT_IN_DOCUMENTS =
  "I couldn't find this in the uploaded documents.";

// A general answer only needs to be non-empty and self-reported sufficient.
// A document answer must also pass the grounding checks.
function evaluate(result, ragContext) {
  if (ragContext) return evaluateGrounding(result, ragContext);

  return result.sufficient && result.answer
    ? { passed: true, reason: "ANSWER_ACCEPTED" }
    : { passed: false, reason: "MODEL_REPORTED_INSUFFICIENT" };
}

function citationsFor(sourceIds, ragContext) {
  if (!ragContext) return [];

  const byId = new Map(ragContext.citations.map(citation => [citation.source_id, citation]));
  return sourceIds.map(id => byId.get(id)).filter(Boolean);
}

async function attempt(provider, generate, query, ragContext, attempts) {
  const startedAt = Date.now();

  try {
    const result = await generate(query, { ragContext });
    const evaluation = evaluate(result, ragContext);

    attempts.push({
      provider,
      model: result.model,
      status: evaluation.passed ? "accepted" : "rejected",
      reason: evaluation.reason,
      duration_ms: Date.now() - startedAt
    });

    return evaluation.passed
      ? { ...result, citations: citationsFor(evaluation.sourceIds || [], ragContext) }
      : null;
  } catch (error) {
    console.error("Model call failed", { provider, error: error.message });

    attempts.push({
      provider,
      status: "failed",
      reason: error.message,
      duration_ms: Date.now() - startedAt
    });

    return null;
  }
}

// Local model first, then Bedrock if allowed.
async function generateHybrid(query, ragContext = null) {
  const attempts = [];

  const local = await attempt("ollama", generateLocal, query, ragContext, attempts);
  if (local) return { answer: local, attempts, escalated: false };

  const cloudAllowed = config.bedrock.enabled && (!ragContext || config.bedrock.allowDocuments);
  if (!cloudAllowed) return { answer: null, attempts, escalated: false };

  const cloud = await attempt("amazon-bedrock", generateCloud, query, ragContext, attempts);
  return { answer: cloud, attempts, escalated: true };
}

function response(route, outcome, fallbackText) {
  const { answer, attempts, escalated } = outcome;

  return {
    success: Boolean(answer),
    route,
    answer: answer?.answer || fallbackText,
    provider: answer?.provider || "none",
    model: answer?.model || null,
    citations: answer?.citations || [],
    escalated,
    attempts
  };
}

async function answerQuestion({ query, mode = "auto", documentId = null }) {
  const startedAt = Date.now();
  const finish = result => ({ ...result, processing_time_ms: Date.now() - startedAt });

  const effectiveMode = documentId ? "rag" : mode;
  const ragAttempts = [];

  if (effectiveMode !== "general") {
    const ragContext = await prepareRagContext(query, { documentId });

    if (ragContext.hasEvidence) {
      const outcome = await generateHybrid(query, ragContext);

      if (outcome.answer || effectiveMode === "rag") {
        return finish(response("rag", outcome, "The documents do not contain enough information to answer this reliably."));
      }

      // Auto mode: the documents did not support an answer.
      ragAttempts.push(...outcome.attempts.map(item => ({ ...item, route: "rag" })));
    } else if (effectiveMode === "rag") {
      return finish(response("rag", { answer: null, attempts: [], escalated: false }, NOT_IN_DOCUMENTS));
    }
  }

  const outcome = await generateHybrid(query);
  outcome.attempts.unshift(...ragAttempts);

  return finish(response("general", outcome, "A reliable answer is not available right now. Please try again."));
}

module.exports = { answerQuestion };
