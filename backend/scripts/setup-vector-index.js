"use strict";

// Creates the Atlas Vector Search index on document_chunks, or reports
// its status if it already exists. Run once: npm run setup:index

const config = require("../src/config/env");
const { connectDatabase, closeDatabase } = require("../src/config/database");
const { embedTexts } = require("../src/services/llm/embedding.provider");

async function main() {
  const db = await connectDatabase();
  const collection = db.collection("document_chunks");
  const name = config.rag.vectorIndex;

  // document_chunks must exist before a search index can be created on it.
  const exists = await db.listCollections({ name: "document_chunks" }).hasNext();
  if (!exists) await db.createCollection("document_chunks");

  const existing = (await collection.listSearchIndexes().toArray()).find(index => index.name === name);

  if (existing) {
    console.log(`Index "${name}" exists: status=${existing.status}, queryable=${existing.queryable}`);
    return;
  }

  // The index dimensions must match the embedding model's output.
  const { dimensions, model } = await embedTexts(["dimension probe"]);
  console.log(`Embedding model ${model} produces ${dimensions} dimensions`);

  await collection.createSearchIndex({
    name,
    type: "vectorSearch",
    definition: {
      fields: [
        { type: "vector", path: "embedding", numDimensions: dimensions, similarity: "cosine" },
        { type: "filter", path: "embeddingModel" },
        { type: "filter", path: "documentId" }
      ]
    }
  });

  console.log(`Index "${name}" created. Atlas needs about a minute to build it.`);
}

main()
  .catch(error => {
    console.error("Vector index setup failed:", error.message);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
