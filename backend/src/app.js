"use strict";

const crypto = require("node:crypto");
const express = require("express");

const requireApiKey = require("./middleware/api-key");
const { notFound, errorHandler } = require("./middleware/error-handler");
const chatRoutes = require("./routes/chat.routes");
const documentRoutes = require("./routes/document.routes");

function createApp() {
  const app = express();

  app.disable("x-powered-by");

  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID();
    res.setHeader("X-Request-ID", req.requestId);
    next();
  });

  app.use(express.json({ limit: "32kb" }));

  app.get("/health", (req, res) => {
    res.json({ status: "ok", service: "rag-chatbot" });
  });

  app.use("/api", requireApiKey);
  app.use("/api/chat", chatRoutes);
  app.use("/api/documents", documentRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
