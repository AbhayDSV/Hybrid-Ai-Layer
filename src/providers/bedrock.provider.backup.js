const {
  BedrockRuntimeClient,
  ConverseCommand
} = require("@aws-sdk/client-bedrock-runtime");

const region = process.env.AWS_REGION || "ap-south-1";
const modelId = process.env.BEDROCK_MODEL_ID;

const client = new BedrockRuntimeClient({
  region,
  maxAttempts: 2
});

async function generateCloud(query) {
  if (!modelId) {
    throw new Error("BEDROCK_MODEL_NOT_CONFIGURED");
  }

  const command = new ConverseCommand({
    modelId,

    system: [
      {
        text:
          "You are an accurate business AI assistant. " +
          "Answer the question using information available " +
          "to you. Do not invent company-specific facts. " +
          "If information is unavailable, clearly say so."
      }
    ],

    messages: [
      {
        role: "user",
        content: [
          {
            text: query
          }
        ]
      }
    ],

    inferenceConfig: {
      maxTokens: 1024,
      temperature: 0.2
    }
  });

  const response = await client.send(
    command,
    {
      abortSignal: AbortSignal.timeout(
        Number(process.env.BEDROCK_TIMEOUT_MS || 60000)
      )
    }
  );

  const answer = (
    response.output?.message?.content || []
  )
    .filter(block => typeof block.text === "string")
    .map(block => block.text)
    .join("\n")
    .trim();

  if (!answer) {
    throw new Error("BEDROCK_EMPTY_RESPONSE");
  }

  return {
    answer,
    provider: "amazon-bedrock",
    model: modelId,
    usage: {
      input_tokens: response.usage?.inputTokens ?? null,
      output_tokens: response.usage?.outputTokens ?? null
    },
    stop_reason: response.stopReason ?? null
  };
}

module.exports = { generateCloud };
