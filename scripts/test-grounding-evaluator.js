
const assert = require("node:assert/strict");

const { evaluateGrounding } = require(
  "../src/orchestration/grounding-evaluator"
);

const ragContext = {
  context: JSON.stringify({
    source_id: "S1",
    document_id: "test-document",
    document_name: "leave-policy.pdf",
    page_number: 2,
    text:
      "Full-time employees are entitled to 24 days " +
      "of annual leave per calendar year."
  }),
  citations: [
    {
      source_id: "S1",
      document_id: "test-document",
      document_name: "leave-policy.pdf",
      page_number: 2,
      chunk_index: 0
    }
  ]
};

const cases = [
  {
    name: "Supported leave entitlement",
    result: {
      answer: "Employees receive 24 days of annual leave.",
      sufficient: true,
      sourceIds: ["S1"]
    },
    expected: true
  },
  {
    name: "Invented leave entitlement",
    result: {
      answer: "Employees receive 30 days of annual leave.",
      sufficient: true,
      sourceIds: ["S1"]
    },
    expected: false,
    reason: "UNSUPPORTED_NUMERIC_CLAIMS"
  },
  {
    name: "Fabricated citation",
    result: {
      answer: "Employees receive 24 days of annual leave.",
      sufficient: true,
      sourceIds: ["S99"]
    },
    expected: false,
    reason: "UNAUTHORIZED_SOURCE_REFERENCE"
  },
  {
    name: "No citations",
    result: {
      answer: "Employees receive 24 days of annual leave.",
      sufficient: true,
      sourceIds: []
    },
    expected: false,
    reason: "MISSING_SOURCE_CITATIONS"
  },
  {
    name: "Model acknowledges insufficient evidence",
    result: {
      answer: "",
      sufficient: false,
      sourceIds: []
    },
    expected: false,
    reason: "MODEL_REPORTED_INSUFFICIENT"
  }
];

for (const test of cases) {
  const evaluation = evaluateGrounding(
    test.result,
    ragContext
  );

  assert.equal(
    evaluation.passed,
    test.expected,
    test.name
  );

  if (test.reason) {
    assert.equal(
      evaluation.reason,
      test.reason,
      test.name
    );
  }

  // None of these checks establishes factual verification.
  assert.equal(evaluation.verified, false);

  console.log(
    `${evaluation.passed ? "PASS" : "REJECT"} | ` +
    `${test.name} | ${evaluation.reason}`
  );
}

console.log("\nAll grounding evaluator tests passed.");

