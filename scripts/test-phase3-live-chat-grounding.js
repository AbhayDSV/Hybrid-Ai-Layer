
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");

function checkEnvironment() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("SQS_MUST_REMAIN_DISABLED");
  }
}

async function main() {
  checkEnvironment();

  process.env.OLLAMA_URL =
    "http://127.0.0.1:11434";

  process.env.LOCAL_MODEL =
    "llama3.2:3b";

  const {
    generateLocal
  } = require("../src/providers/ollama.provider");

  const {
    evaluateGrounding
  } = require("../src/orchestration/grounding-evaluator");

  const ragContext = {
    context: JSON.stringify({
      source_id: "S1",
      document_id: "phase3-test-document",
      document_name: "phase3-test-document.pdf",
      page_number: 1,
      text:
        "The Hybrid AI Gateway uses Ollama embeddings " +
        "with 768 dimensions for document retrieval."
    }),

    citations: [
      {
        source_id: "S1",
        document_id: "phase3-test-document",
        document_name: "phase3-test-document.pdf",
        page_number: 1,
        chunk_index: 0
      }
    ],

    evidenceCount: 1,
    hasEvidence: true
  };

  console.log("PHASE3_LIVE_CHAT_PREFLIGHT", {
    model: process.env.LOCAL_MODEL,
    evidenceCount: ragContext.evidenceCount,
    sourceIds: ["S1"]
  });

  if (!process.argv.includes("--apply")) {
    console.log("PHASE3_LIVE_CHAT_DRY_RUN");
    return;
  }

  // C285A: Invoke the real Ollama provider.
  const local = await generateLocal(
    "According to the document, how many " +
    "dimensions do the Ollama embeddings have?",
    { ragContext }
  );

  console.log("LOCAL_MODEL_RESULT", {
    model: local.model,
    sufficient: local.sufficient,
    sourceIds: local.sourceIds,
    answer: local.answer
  });

  assert.equal(local.provider, "ollama");
  assert.equal(local.mode, "rag");

  console.log(
    "PASS C285A: Real Ollama RAG inference completed"
  );

  // C285B: Evaluate the real model's answer.
  const evaluation =
    evaluateGrounding(local, ragContext);

  console.log("GROUNDING_EVALUATION", evaluation);

  assert.equal(
    evaluation.passed,
    true,
    "REAL_MODEL_ANSWER_FAILED_GROUNDING"
  );

  assert.ok(local.answer.includes("768"));

  assert.deepEqual(
    evaluation.sourceIds,
    ["S1"]
  );

  console.log(
    "PASS C285B: Real answer accepted with S1 citation"
  );

  // C285C: Reject a fabricated source ID.
  const fabricated = evaluateGrounding(
    {
      answer:
        "Ollama embeddings use 768 dimensions.",
      sufficient: true,
      sourceIds: ["S999"]
    },
    ragContext
  );

  assert.equal(fabricated.passed, false);

  assert.equal(
    fabricated.reason,
    "UNAUTHORIZED_SOURCE_REFERENCE"
  );

  console.log(
    "PASS C285C: Fabricated citation rejected"
  );

  // C285D: Reject an unsupported number.
  const unsupported = evaluateGrounding(
    {
      answer:
        "Ollama embeddings use 2048 dimensions.",
      sufficient: true,
      sourceIds: ["S1"]
    },
    ragContext
  );

  assert.equal(unsupported.passed, false);

  assert.equal(
    unsupported.reason,
    "UNSUPPORTED_NUMERIC_CLAIMS"
  );

  console.log(
    "PASS C285D: Unsupported numeric claim rejected"
  );

  // C285E: Reject missing citations.
  const missing = evaluateGrounding(
    {
      answer:
        "Ollama embeddings use 768 dimensions.",
      sufficient: true,
      sourceIds: []
    },
    ragContext
  );

  assert.equal(missing.passed, false);

  assert.equal(
    missing.reason,
    "MISSING_SOURCE_CITATIONS"
  );

  console.log(
    "PASS C285E: Missing citation rejected"
  );

  // C285F: Reject an unsupported answer.
  const insufficient = evaluateGrounding(
    {
      answer: "",
      sufficient: false,
      sourceIds: []
    },
    ragContext
  );

  assert.equal(insufficient.passed, false);

  console.log(
    "PASS C285F: Insufficient answer rejected"
  );

  console.log(
    "PHASE3_LIVE_CHAT_GROUNDING_PASSED"
  );
}

main().catch(error => {
  console.error("PHASE3_LIVE_CHAT_FAILED", {
    name: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

