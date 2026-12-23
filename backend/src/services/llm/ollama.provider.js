"use strict";

const config = require("../../config/env");
const { buildMessages, parseModelAnswer } = require("./prompts");

// Local model: always gets the first attempt.
async function generateLocal(query, { ragContext = null } = {}) {
  const { system, user } = buildMessages(query, ragContext);

  const response = await fetch(`${config.ollama.url}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.ollama.chatModel,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      format: "json",
      stream: false,
      options: { temperature: 0 }
    }),
    signal: AbortSignal.timeout(config.ollama.timeoutMs)
  });

  if (!response.ok) {
    throw new Error(`OLLAMA_HTTP_${response.status}`);
  }

  const data = await response.json();

  return {
    ...parseModelAnswer(data.message?.content || "", ragContext),
    provider: "ollama",
    model: data.model || config.ollama.chatModel
  };
}

module.exports = { generateLocal };
