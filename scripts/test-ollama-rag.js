
require("dotenv").config();

const { generateLocal } =
  require("../src/providers/ollama.provider");

async function main() {
  const query = "How many annual leave days are allowed?";

  const ragContext = {
    context: JSON.stringify({
      source_id: "S1",
      document_id: "test-document",
      document_name: "sample-hr-policy.pdf",
      page_number: 2,
      text:
        "Full-time employees receive 24 days of " +
        "annual leave per calendar year."
    }),

    citations: [
      {
        source_id: "S1",
        document_id: "test-document",
        document_name: "sample-hr-policy.pdf",
        page_number: 2,
        chunk_index: 0
      }
    ],

    evidenceCount: 1,
    hasEvidence: true
  };

  const result = await generateLocal(query, {
    ragContext
  });

  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error("OLLAMA_RAG_TEST_FAILED", {
    error_name: error.name,
    error_message: error.message
  });

  process.exitCode = 1;
});

