"use strict";

const { BedrockRuntimeClient, ConverseCommand } = require("@aws-sdk/client-bedrock-runtime");

const config = require("../../config/env");
const { buildMessages, parseModelAnswer } = require("./prompts");

let client;

function getClient() {
  client ??= new BedrockRuntimeClient({ region: config.bedrock.region, maxAttempts: 2 });
  return client;
}

// Cloud fallback: used only when the local answer is not good enough.
async function generateCloud(query, { ragContext = null } = {}) {
  if (!config.bedrock.modelId) {
    throw new Error("BEDROCK_MODEL_NOT_CONFIGURED");
  }

  const { system, user } = buildMessages(query, ragContext);

  const result = await getClient().send(
    new ConverseCommand({
      modelId: config.bedrock.modelId,
      system: [{ text: system }],
      messages: [{ role: "user", content: [{ text: user }] }],
      inferenceConfig: { maxTokens: 1024, temperature: 0.2 }
    }),
    { abortSignal: AbortSignal.timeout(config.bedrock.timeoutMs) }
  );

  if (result.stopReason === "max_tokens") {
    throw new Error("BEDROCK_OUTPUT_TRUNCATED");
  }

  const text = (result.output?.message?.content || [])
    .filter(block => typeof block.text === "string")
    .map(block => block.text)
    .join("\n")
    .trim();

  if (!text) {
    throw new Error("BEDROCK_EMPTY_RESPONSE");
  }

  return {
    ...parseModelAnswer(extractJson(text), ragContext),
    provider: "amazon-bedrock",
    model: config.bedrock.modelId
  };
}

// Some models wrap JSON in a code fence; keep only the object.
function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start !== -1 && end > start ? text.slice(start, end + 1) : text;
}

module.exports = { generateCloud };
