const OLLAMA_URL = process.env.OLLAMA_URL;
const EMBEDDING_MODEL =
  process.env.EMBEDDING_MODEL || "nomic-embed-text";

async function embedTexts(texts) {
  if (!Array.isArray(texts) || !texts.length) {
    throw new Error("NO_TEXT_TO_EMBED");
  }

  const response = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      input: texts,
      truncate: false
    }),
    signal: AbortSignal.timeout(90000)
  });

  if (!response.ok) {
    throw new Error(`EMBEDDING_HTTP_${response.status}`);
  }

  const data = await response.json();
  const vectors = data.embeddings;

  if (
    !Array.isArray(vectors) ||
    vectors.length !== texts.length
  ) {
    throw new Error("INVALID_EMBEDDING_RESPONSE");
  }

  const dimensions = vectors[0]?.length;

  if (
    !Number.isInteger(dimensions) ||
    dimensions <= 0 ||
    !vectors.every(
      vector =>
        Array.isArray(vector) &&
        vector.length === dimensions &&
        vector.every(Number.isFinite)
    )
  ) {
    throw new Error("INVALID_EMBEDDING_DIMENSIONS");
  }

  return {
    vectors,
    dimensions,
    model: EMBEDDING_MODEL
  };
}

module.exports = { embedTexts };
