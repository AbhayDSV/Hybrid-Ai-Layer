
"use strict";

require("dotenv").config();

const express = require("express");
const crypto = require("node:crypto");

const authenticate = require("./src/middleware/authenticate");

const chatRoutes = require("./src/routes/chat.routes");
const documentRoutes = require("./src/routes/document.routes");
const ragRoutes = require("./src/routes/rag.routes");

const { audit } = require("./src/services/audit.service");

const {
  connectMongoDB,
  closeMongoDB
} = require("./src/config/mongodb");

const {
  createMcpRoutes
} = require("./src/mcp/routes");

const {
  createApplicationRoutes
} = require("./src/app");

const app = express();

const PORT = Number(process.env.PORT || 3000);

if (
  !process.env.OLLAMA_URL ||
  !process.env.LOCAL_MODEL ||
  !process.env.API_KEY
) {
  throw new Error("Missing required environment configuration");
}

// --------------------------------------------------
// 1. Request tracking
// --------------------------------------------------

app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();

  res.setHeader("X-Request-ID", req.requestId);

  next();
});

// --------------------------------------------------
// 2. JSON parsing
// --------------------------------------------------

app.use(express.json({ limit: "32kb" }));

// --------------------------------------------------
// 3. Audit failed HTTP requests
// --------------------------------------------------

app.use((req, res, next) => {
  res.on("finish", () => {
    if (res.statusCode >= 400) {
      audit("HTTP_REQUEST_REJECTED_OR_FAILED", {
        request_id: req.requestId,
        method: req.method,
        path: req.path,
        status_code: res.statusCode
      });
    }
  });

  next();
});

// --------------------------------------------------
// 4. Health check
// --------------------------------------------------

app.get("/health", authenticate, (req, res) => {
  res.json({
    status: "ok",
    service: "hybrid-ai-gateway"
  });
});

// --------------------------------------------------
// 5. Error handling
// Register after all application routes.
// --------------------------------------------------

function registerErrorHandler() {
  app.use((err, req, res, next) => {
    console.error("Request error", {
      request_id: req.requestId,
      error_type: err.name
    });

    if (res.headersSent) {
      return next(err);
    }

    const status =
      Number.isInteger(err.status) &&
      err.status >= 400 &&
      err.status <= 599
        ? err.status
        : 500;

    return res.status(status).json({
      success: false,
      request_id: req.requestId,
      error:
        status >= 500
          ? "Internal server error"
          : "Invalid request"
    });
  });
}

// --------------------------------------------------
// 6. Start server after MongoDB initialization
// --------------------------------------------------

async function startServer() {
  try {
    // Reuse the existing MongoDB connection.
    const db = await connectMongoDB();

    // Phase 4 Cognito routes.
    // Register BEFORE the existing /api routes.
    const mcpRoutes = createMcpRoutes(db);

    app.use(
      "/api/mcp",
      mcpRoutes
    );

    // Cognito-authenticated application API used by the
    // frontend. Must be registered before the API-key /api
    // routes, whose middleware applies to every /api path.
    const application = await createApplicationRoutes(
      db,
      mcpRoutes.services
    );

    app.use("/api/app", ...application.authenticated, application.app);
    app.use("/api/admin", ...application.authenticated, application.admin);
    app.use("/api/platform", ...application.authenticated, application.platform);

    // Existing Hybrid AI routes (API key, development only).
    app.use("/api", chatRoutes);

    // Existing document management.
    app.use("/api/documents", documentRoutes);

    // Existing RAG retrieval.
    app.use("/api/rag", ragRoutes);

    // Error handling always comes after routes.
    registerErrorHandler();

    const server = app.listen(
      PORT,
      "127.0.0.1",
      () => {
        console.log(
          `Hybrid AI Gateway running at http://127.0.0.1:${PORT}`
        );
      }
    );

    server.on("error", async error => {
      console.error("SERVER_LISTEN_FAILED", {
        error_type: error.name,
        error_code: error.code
      });

      await closeMongoDB();
      process.exit(1);
    });

    // Graceful shutdown.
    let shuttingDown = false;

    async function shutdown(signal) {
      if (shuttingDown) return;

      shuttingDown = true;

      console.log(
        `Received ${signal}. Shutting down...`
      );

      server.close(async error => {
        if (error) {
          console.error("SERVER_CLOSE_FAILED", {
            error_type: error.name
          });
        }

        try {
          await closeMongoDB();
        } catch (dbError) {
          console.error("MONGODB_CLOSE_FAILED", {
            error_type: dbError.name
          });
        }

        process.exit(error ? 1 : 0);
      });
    }

    process.on("SIGINT", () => shutdown("SIGINT"));

    process.on("SIGTERM", () => shutdown("SIGTERM"));

  } catch (error) {
    console.error("SERVER_STARTUP_FAILED", {
      error_type: error.name,
      error_message: error.message
    });

    await closeMongoDB().catch(() => {});

    process.exitCode = 1;
  }
}

startServer();
