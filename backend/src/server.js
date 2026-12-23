"use strict";

const config = require("./config/env");
const { connectDatabase, closeDatabase } = require("./config/database");
const { failInterruptedProcessing } = require("./repositories/document.repository");
const { createApp } = require("./app");

async function start() {
  await connectDatabase();

  const interrupted = await failInterruptedProcessing();
  if (interrupted) console.warn(`Marked ${interrupted} interrupted document(s) as failed`);

  const server = createApp().listen(config.port, config.host, () => {
    console.log(`RAG chatbot API running at http://${config.host}:${config.port}`);
  });

  let stopping = false;

  function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, shutting down`);

    server.close(async () => {
      await closeDatabase().catch(() => {});
      process.exit(0);
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

start().catch(async error => {
  console.error("Startup failed:", error.message);
  await closeDatabase().catch(() => {});
  process.exit(1);
});
