"use strict";

// One summary record per chatbot question.
// Detailed step events stay in ai_audit_logs and
// mcp_tool_execution_audit, linked by requestId.

// "mail" is kept for records written before the Zoho route
// covered every Zoho app.
const ROUTES = ["rag", "zoho", "mail", "general", "none"];
const PROVIDERS = ["ollama", "amazon-bedrock", "none"];

function createQueryLogRepository(db) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("QUERY_LOG_DATABASE_REQUIRED");
  }

  const collection = db.collection("ai_query_logs");

  async function indexes() {
    await collection.createIndex({ requestId: 1 }, { unique: true });
    await collection.createIndex({ tenantId: 1, createdAt: -1 });
    await collection.createIndex({ tenantId: 1, actorId: 1, createdAt: -1 });
  }

  async function record(entry) {
    if (
      !entry?.requestId ||
      !entry.tenantId ||
      !entry.actorId ||
      !ROUTES.includes(entry.route) ||
      !PROVIDERS.includes(entry.finalProvider)
    ) {
      throw new Error("QUERY_LOG_INVALID");
    }

    await collection.insertOne(
      { ...entry, createdAt: new Date() },
      { writeConcern: { w: "majority" } }
    );
  }

  function buildFilter({ tenantId, actorId, route, provider, success, from, to }) {
    const filter = {};

    if (tenantId) filter.tenantId = tenantId;
    if (actorId) filter.actorId = actorId;
    if (ROUTES.includes(route)) filter.route = route;
    if (PROVIDERS.includes(provider)) filter.finalProvider = provider;
    if (success === "true" || success === "false") {
      filter.success = success === "true";
    }

    const range = {};
    const fromDate = from ? new Date(from) : null;
    const toDate = to ? new Date(to) : null;

    if (fromDate && !Number.isNaN(fromDate.getTime())) range.$gte = fromDate;
    if (toDate && !Number.isNaN(toDate.getTime())) range.$lte = toDate;
    if (Object.keys(range).length) filter.createdAt = range;

    return filter;
  }

  async function list(query = {}) {
    const limit = Math.min(
      Math.max(Number.parseInt(query.limit, 10) || 50, 1),
      200
    );

    const skip = Math.max(Number.parseInt(query.skip, 10) || 0, 0);
    const filter = buildFilter(query);

    const [items, total] = await Promise.all([
      collection
        .find(filter, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      collection.countDocuments(filter)
    ]);

    return { items, total, limit, skip };
  }

  async function stats(query = {}) {
    const filter = buildFilter(query);

    const [summary] = await collection.aggregate([
      { $match: filter },
      {
        $facet: {
          total: [{ $count: "count" }],
          byRoute: [{ $group: { _id: "$route", count: { $sum: 1 } } }],
          byProvider: [{ $group: { _id: "$finalProvider", count: { $sum: 1 } } }],
          escalated: [{ $match: { escalated: true } }, { $count: "count" }],
          failed: [{ $match: { success: false } }, { $count: "count" }],
          latency: [{ $group: { _id: null, avg: { $avg: "$latencyMs" } } }]
        }
      }
    ]).toArray();

    const toMap = rows => Object.fromEntries(
      rows.map(row => [row._id || "unknown", row.count])
    );

    return {
      total: summary.total[0]?.count || 0,
      byRoute: toMap(summary.byRoute),
      byProvider: toMap(summary.byProvider),
      escalated: summary.escalated[0]?.count || 0,
      failed: summary.failed[0]?.count || 0,
      avgLatencyMs: Math.round(summary.latency[0]?.avg || 0)
    };
  }

  return Object.freeze({
    indexes,
    record,
    list,
    stats
  });
}

module.exports = {
  createQueryLogRepository
};
