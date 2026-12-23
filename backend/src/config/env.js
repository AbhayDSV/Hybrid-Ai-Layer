"use strict";

const path = require("node:path");

// Load backend/.env regardless of the directory the process starts in.
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

function required(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function number(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);

  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a number`);
  }

  return value;
}

function flag(name) {
  return process.env[name] === "true";
}

const config = Object.freeze({
  port: number("PORT", 3001),
  host: process.env.HOST || "127.0.0.1",
  apiKey: required("API_KEY"),

  mongo: Object.freeze({
    uri: required("MONGODB_URI"),
    database: required("MONGODB_DB")
  }),

  ollama: Object.freeze({
    url: required("OLLAMA_URL").replace(/\/+$/, ""),
    chatModel: required("LOCAL_MODEL"),
    embeddingModel: process.env.EMBEDDING_MODEL || "nomic-embed-text",
    timeoutMs: number("LOCAL_TIMEOUT_MS", 90000)
  }),

  bedrock: Object.freeze({
    // Cloud fallback runs only when explicitly enabled and configured.
    enabled: flag("CLOUD_FALLBACK_ENABLED") && Boolean(process.env.BEDROCK_MODEL_ID),
    // Sending document excerpts to the cloud needs its own approval.
    allowDocuments: flag("RAG_CLOUD_FALLBACK_ENABLED"),
    modelId: process.env.BEDROCK_MODEL_ID || null,
    region: process.env.AWS_REGION || "ap-south-1",
    timeoutMs: number("BEDROCK_TIMEOUT_MS", 60000)
  }),

  rag: Object.freeze({
    vectorIndex: process.env.RAG_VECTOR_INDEX || "rag_vector_index",
    chunkSize: number("RAG_CHUNK_SIZE", 1000),
    chunkOverlap: number("RAG_CHUNK_OVERLAP", 150),
    topK: number("RAG_TOP_K", 5),
    minScore: number("RAG_MIN_SCORE", 0.65)
  }),

  // Optional: keep a copy of each uploaded original in S3.
  s3: Object.freeze({
    bucket: process.env.S3_BUCKET || null,
    region: process.env.S3_REGION || process.env.AWS_REGION || "ap-south-1"
  })
});

module.exports = config;
