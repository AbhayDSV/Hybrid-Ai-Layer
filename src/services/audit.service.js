const crypto = require("node:crypto");

function audit(event, data = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    type: "AI_AUDIT",
    event,
    ...data
  };

  console.log(JSON.stringify(record));
}

function queryHash(query) {
  return crypto
    .createHash("sha256")
    .update(query)
    .digest("hex");
}

module.exports = { audit, queryHash };
