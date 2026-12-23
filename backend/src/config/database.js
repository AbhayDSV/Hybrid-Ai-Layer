"use strict";

const { MongoClient } = require("mongodb");
const config = require("./env");

let client;
let db;

async function connectDatabase() {
  if (db) return db;

  client = new MongoClient(config.mongo.uri, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 10000
  });

  await client.connect();
  db = client.db(config.mongo.database);
  await db.command({ ping: 1 });

  await Promise.all([
    db.collection("documents").createIndex({ documentId: 1 }, { unique: true }),
    db.collection("documents").createIndex({ status: 1, createdAt: -1 }),
    db.collection("document_chunks").createIndex({ documentId: 1, chunkIndex: 1 })
  ]);

  console.log("MongoDB connected");
  return db;
}

function getDatabase() {
  if (!db) throw new Error("Database is not connected");
  return db;
}

async function closeDatabase() {
  await client?.close();
  client = undefined;
  db = undefined;
}

module.exports = { connectDatabase, getDatabase, closeDatabase };
