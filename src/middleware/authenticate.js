const crypto = require("node:crypto");

function authenticate(req, res, next) {
  const apiKey = process.env.API_KEY;

  if (!apiKey) {
    return res.status(503).json({
      success: false,
      error: "Authentication is not configured"
    });
  }

  const supplied = req.get("X-API-Key") || "";

  const expectedHash = crypto
    .createHash("sha256")
    .update(apiKey)
    .digest();

  const suppliedHash = crypto
    .createHash("sha256")
    .update(supplied)
    .digest();

  if (!crypto.timingSafeEqual(expectedHash, suppliedHash)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
      request_id: req.requestId
    });
  }

  next();
}

module.exports = authenticate;
