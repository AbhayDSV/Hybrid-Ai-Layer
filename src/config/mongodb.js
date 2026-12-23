
const { MongoClient } = require("mongodb");

const {
  createProcessingOutboxRepository
} = require("../repositories/processing-outbox.repository");

const {
  createIdempotentAuditRepository
} = require("../repositories/idempotent-audit.repository");

let client;
let db;
let connectionPromise;

async function connectMongoDB() {
  if (db) return db;

  // Prevent concurrent callers from opening
  // multiple MongoDB connections.
  if (connectionPromise) {
    return connectionPromise;
  }

  connectionPromise = (async () => {
    const uri = process.env.MONGODB_URI;
    const databaseName = process.env.MONGODB_DB;

    if (!uri || !databaseName) {
      throw new Error("MongoDB configuration is missing");
    }

    const newClient = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10000
    });

    try {
      await newClient.connect();

      const connectedDb = newClient.db(databaseName);

      await connectedDb.command({ ping: 1 });

      // Initialize processing outbox indexes.
      const processingOutbox =
        createProcessingOutboxRepository(connectedDb);

      await processingOutbox.initializeIndexes();

      // Initialize unique audit-event index.
// Existing legacy audits without eventId are unaffected.
const idempotentAudit =
  createIdempotentAuditRepository(connectedDb);

await idempotentAudit.initializeIndexes();

console.log("IDEMPOTENT_AUDIT_INDEX_READY");

      // Publish the connection only after initialization.
      client = newClient;
      db = connectedDb;

      console.log("MongoDB connected successfully");
      console.log("DOCUMENT_PROCESSING_OUTBOX_READY");

      return db;

    } catch (error) {
      await newClient.close().catch(() => {});
      throw error;
    }
  })();

  try {
    return await connectionPromise;
  } finally {
    connectionPromise = undefined;
  }
}

async function closeMongoDB() {
  if (connectionPromise) {
    await connectionPromise.catch(() => {});
  }

  if (client) {
    await client.close();
  }

  client = undefined;
  db = undefined;
}

function getMongoClient() {
  if (!client || !db) {
    throw new Error("MONGODB_NOT_CONNECTED");
  }

  return client;
}

module.exports = {
  connectMongoDB,
  closeMongoDB,
  getMongoClient
};