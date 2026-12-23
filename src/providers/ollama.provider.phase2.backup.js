const OLLAMA_URL = process.env.OLLAMA_URL;
const LOCAL_MODEL = process.env.LOCAL_MODEL;

async function generateLocal(query) {
  const response = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: LOCAL_MODEL,
      messages: [
        {
          role: "system",
          content: `
You are a local AI assistant.

Return ONLY valid JSON:
{
  "answer": "Your answer",
  "sufficient": true,
  "reason": "Brief reason"
}

Rules:
- Answer accurately and concisely.
- Set sufficient=false if you lack required information.
- Never invent private company information.
- Never claim to have searched documents, tools or websites
  unless their results were supplied.
- If information is missing, clearly state what is missing.
`
        },
        {
          role: "user",
          content: query
        }
      ],
      format: "json",
      stream: false,
      options: {
        temperature: 0
      }
    }),
    signal: AbortSignal.timeout(
      Number(process.env.LOCAL_TIMEOUT_MS || 90000)
    )
  });

  if (!response.ok) {
    throw new Error(`OLLAMA_HTTP_${response.status}`);
  }

  const data = await response.json();
  const parsed = JSON.parse(data.message?.content || "{}");

  if (
    typeof parsed.answer !== "string" ||
    typeof parsed.sufficient !== "boolean"
  ) {
    throw new Error("INVALID_LOCAL_RESPONSE");
  }

  return {
    answer: parsed.answer.trim(),
    sufficient: parsed.sufficient,
    reason: typeof parsed.reason === "string"
      ? parsed.reason.slice(0, 300)
      : "",
    provider: "ollama",
    model: data.model || LOCAL_MODEL
  };
}

module.exports = { generateLocal };
