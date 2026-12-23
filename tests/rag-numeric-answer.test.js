
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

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

test("C287: supported numeric-only answer accepted", () => {
  const result = evaluateGrounding({
    answer: "768",
    sufficient: true,
    sourceIds: ["S1"]
  }, ragContext);

  assert.equal(result.passed, true);
  assert.deepEqual(result.sourceIds, ["S1"]);
});

test("C288: unsupported numeric-only answer rejected", () => {
  const result = evaluateGrounding({
    answer: "2048",
    sufficient: true,
    sourceIds: ["S1"]
  }, ragContext);

  assert.equal(result.passed, false);
  assert.equal(result.reason, "UNSUPPORTED_NUMERIC_CLAIMS");
});

test("C289: fabricated numeric citation rejected", () => {
  const result = evaluateGrounding({
    answer: "768",
    sufficient: true,
    sourceIds: ["S999"]
  }, ragContext);

  assert.equal(result.passed, false);
  assert.equal(result.reason, "UNAUTHORIZED_SOURCE_REFERENCE");
});

test("C290: numeric answer without citations rejected", () => {
  const result = evaluateGrounding({
    answer: "768",
    sufficient: true,
    sourceIds: []
  }, ragContext);

  assert.equal(result.passed, false);
  assert.equal(result.reason, "MISSING_SOURCE_CITATIONS");
});

test("C291: unrelated textual answer rejected", () => {
  const result = evaluateGrounding({
    answer: "The company headquarters is located in Paris.",
    sufficient: true,
    sourceIds: ["S1"]
  }, ragContext);

  assert.equal(result.passed, false);
  assert.equal(result.reason, "NO_LEXICAL_EVIDENCE_OVERLAP");
});

