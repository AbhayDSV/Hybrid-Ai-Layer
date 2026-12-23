const { connectMongoDB } = require("../config/mongodb");

async function saveAuditEvent({
  tenantId,
  requestId,
  event,
  provider = null,
  model = null,
  status,
  durationMs = null,
  details = {}
}) {
  if (!tenantId || !requestId || !event || !status) {
    throw new Error("Missing required audit fields");
  }

  const db = await connectMongoDB();

  const record = {
    tenantId,
    requestId,
    event,
    provider,
    model,
    status,
    durationMs,
    details,
    timestamp: new Date()
  };

try {
  await db.collection("ai_audit_logs").insertOne(
    record,
    { writeConcern: { w: "majority" } }
  );
} catch (cause) {
  const error = new Error("AUDIT_WRITE_FAILED");
  error.code = "AUDIT_WRITE_FAILED";
  error.cause = cause;
  throw error;
}
  return record;
}

module.exports = { saveAuditEvent };
