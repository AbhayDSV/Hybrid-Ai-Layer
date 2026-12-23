"use strict";

// Multi-turn JSON chat used by the Zoho tool agent. Both providers
// take the same input so the agent can run locally first and repeat
// the identical loop on Bedrock when the local model cannot finish.

const {
  BedrockRuntimeClient,
  ConverseCommand
} = require("@aws-sdk/client-bedrock-runtime");

let bedrock = null;

function parseJson(text, provider) {
  const trimmed = String(text || "").trim();

  // Some models wrap JSON in prose or code fences.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error(`${provider}_INVALID_JSON`);
  }

  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    throw new Error(`${provider}_INVALID_JSON`);
  }
}

async function chatLocal({ system, messages }) {
  const model = process.env.TOOL_AGENT_LOCAL_MODEL || process.env.LOCAL_MODEL;

  const response = await fetch(`${process.env.OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...messages],
      format: "json",
      stream: false,
      options: { temperature: 0 }
    }),
    signal: AbortSignal.timeout(
      Number(process.env.LOCAL_TIMEOUT_MS || 90000)
    )
  });

  if (!response.ok) {
    throw new Error(`OLLAMA_HTTP_${response.status}`);
  }

  const data = await response.json();

  return {
    json: parseJson(data.message?.content, "LOCAL"),
    provider: "ollama",
    model: data.model || model
  };
}

async function chatCloud({ system, messages }) {
  const model = process.env.BEDROCK_MODEL_ID;

  if (!model) {
    throw new Error("BEDROCK_MODEL_NOT_CONFIGURED");
  }

  bedrock ??= new BedrockRuntimeClient({
    region: process.env.AWS_REGION || "ap-south-1",
    maxAttempts: 2
  });

  const result = await bedrock.send(
    new ConverseCommand({
      modelId: model,
      system: [{ text: `${system}\nReturn only a JSON object.` }],
      messages: messages.map(message => ({
        role: message.role,
        content: [{ text: message.content }]
      })),
      inferenceConfig: { maxTokens: 1500, temperature: 0 }
    }),
    {
      abortSignal: AbortSignal.timeout(
        Number(process.env.BEDROCK_TIMEOUT_MS || 60000)
      )
    }
  );

  const text = (result.output?.message?.content || [])
    .filter(block => typeof block.text === "string")
    .map(block => block.text)
    .join("\n");

  return {
    json: parseJson(text, "BEDROCK"),
    provider: "amazon-bedrock",
    model
  };
}

module.exports = {
  chatLocal,
  chatCloud,
  parseJson
};
