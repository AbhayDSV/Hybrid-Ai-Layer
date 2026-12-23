"use strict";

const config = require("../../config/env");

// Embeds texts with the local Ollama embedding model.
async function embedTexts(texts) {
  if (!Array.isArray(texts) || !texts.length) {
    throw new Error("NO_TEXT_TO_EMBED");
  }

  const response = await fetch(`${config.ollama.url}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.ollama.embeddingModel,
      input: texts,
      truncate: false
    }),
    signal: AbortSignal.timeout(90000)
  });

  if (!response.ok) {
    throw new Error(`EMBEDDING_HTTP_${response.status}`);
  }

  const { embeddings: vectors } = await response.json();

  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error("INVALID_EMBEDDING_RESPONSE");
  }

  const dimensions = vectors[0]?.length;

  const valid =
    Number.isInteger(dimensions) &&
    dimensions > 0 &&
    vectors.every(vector =>
      Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite)
    );

  if (!valid) {
    throw new Error("INVALID_EMBEDDING_DIMENSIONS");
  }

  return { vectors, dimensions, model: config.ollama.embeddingModel };
}

module.exports = { embedTexts };
