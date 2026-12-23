require("dotenv").config();

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

async function main() {
  const db = await connectMongoDB();

  const collection = db.collection("document_chunks");

  const indexes = await collection
    .listSearchIndexes()
    .toArray();

  const indexName =
    process.env.RAG_VECTOR_INDEX || "rag_vector_index";

  const index = indexes.find(i => i.name === indexName);

  if (!index) {
    throw new Error("RAG_VECTOR_INDEX_NOT_FOUND");
  }

  console.log({
    index_name: index.name,
    type: index.type,
    status: index.status,
    queryable: index.queryable
  });

  if (!index.queryable) {
    throw new Error("RAG_VECTOR_INDEX_NOT_READY");
  }

  console.log("VECTOR_INDEX_READY");
}

main()
  .catch(error => {
    console.error("VECTOR_INDEX_CHECK_FAILED", {
      name: error.name,
      message: error.message
    });

    process.exitCode = 1;
  })
  .finally(closeMongoDB);
