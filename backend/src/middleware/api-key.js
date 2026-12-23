"use strict";

const crypto = require("node:crypto");
const config = require("../config/env");

const hash = value => crypto.createHash("sha256").update(value).digest();

const expected = hash(config.apiKey);

// Requires the shared API key in the X-API-Key header.
// Hashing first keeps the comparison constant-time for any length.
function requireApiKey(req, res, next) {
  const supplied = hash(req.get("X-API-Key") || "");

  if (!crypto.timingSafeEqual(expected, supplied)) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  next();
}

module.exports = requireApiKey;
