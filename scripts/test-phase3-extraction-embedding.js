
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");

const {
  extractDocument
} = require("../src/services/document-extractor");

const {
  splitText
} = require("../src/services/text-chunker");

const OLLAMA_URL = "http://127.0.0.1:11434";
const MODEL = "nomic-embed-text:latest";
const DIMENSIONS = 768;

function getContentType(filename) {
  const extension = path.extname(filename).toLowerCase();

  if (extension === ".pdf") {
    return "application/pdf";
  }

  if (extension === ".docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }

  if (extension === ".txt") {
    return "text/plain";
  }

  throw new Error("UNSUPPORTED_TEST_FILE_TYPE");
}

function extractChunkText(chunk) {
  if (typeof chunk === "string") {
    return chunk;
  }

  if (chunk && typeof chunk === "object") {
    for (const key of ["text", "content", "chunkText"]) {
      if (typeof chunk[key] === "string") {
        return chunk[key];
      }
    }
  }

  throw new Error(
    "CHUNK_TEXT_FORMAT_UNRECOGNIZED"
  );
}

async function generateEmbeddings(texts) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    60000
  );

  try {
    const response = await fetch(
      `${OLLAMA_URL}/api/embed`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: MODEL,
          input: texts
        }),
        signal: controller.signal
      }
    );

    if (!response.ok) {
      throw new Error(
        `OLLAMA_HTTP_ERROR_${response.status}`
      );
    }

    const result = await response.json();

    assert.ok(
      Array.isArray(result.embeddings),
      "EMBEDDINGS_ARRAY_MISSING"
    );

    assert.equal(
      result.embeddings.length,
      texts.length,
      "EMBEDDING_COUNT_MISMATCH"
    );

    for (const vector of result.embeddings) {
      assert.ok(
        Array.isArray(vector),
        "EMBEDDING_VECTOR_INVALID"
      );

      assert.equal(
        vector.length,
        DIMENSIONS,
        "EMBEDDING_DIMENSION_MISMATCH"
      );

      assert.ok(
        vector.every(Number.isFinite),
        "EMBEDDING_HAS_NON_FINITE_VALUES"
      );
    }

    return result.embeddings;
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  const filename = process.argv[2];

  if (!filename) {
    console.error(
      "Usage: node scripts/test-phase3-extraction-embedding.js /path/to/test.pdf"
    );
    process.exitCode = 1;
    return;
  }

  const contentType = getContentType(filename);
  const buffer = await fs.readFile(filename);

  assert.ok(buffer.length > 0, "EMPTY_DOCUMENT");

  assert.ok(
    buffer.length <= 10 * 1024 * 1024,
    "DOCUMENT_TOO_LARGE"
  );

  console.log("PHASE3_EXTRACTION_TEST_STARTED", {
    file: path.basename(filename),
    contentType,
    bytes: buffer.length
  });

  // C267: Execute the existing extractor.
  const pages = await extractDocument(
    buffer,
    contentType
  );

  assert.ok(
    Array.isArray(pages) && pages.length > 0,
    "NO_PAGES_EXTRACTED"
  );

  console.log("PASS C267: Text extracted", {
    pages: pages.length
  });

  // C268: Execute the existing text chunker.
  const chunks = splitText(pages, 1000, 150);

  assert.ok(
    Array.isArray(chunks) && chunks.length > 0,
    "NO_CHUNKS_GENERATED"
  );

  console.log("PASS C268: Chunks generated", {
    chunks: chunks.length
  });

  // Verify a small sample of actual extracted text.
  const sample = chunks
    .slice(0, 3)
    .map(extractChunkText);

  assert.ok(
    sample.every(text =>
      text.trim().length > 0
    ),
    "EMPTY_CHUNK_TEXT"
  );

  // C269: Actual Ollama embedding request.
  const vectors = await generateEmbeddings(sample);

  console.log("PASS C269: Ollama embeddings generated", {
    model: MODEL,
    vectors: vectors.length,
    dimensions: vectors[0].length
  });

  // C270: Validate embedding-to-chunk mapping.
  assert.equal(vectors.length, sample.length);

  console.log("PASS C270: Chunk-vector mapping valid");

  console.log("PHASE3_EXTRACTION_EMBEDDING_SUCCESS");
}

main().catch(error => {
  console.error(
    "PHASE3_EXTRACTION_EMBEDDING_FAILED",
    {
      name: error.name,
      message: error.message
    }
  );

  process.exitCode = 1;
});

