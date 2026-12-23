"use strict";

// An error a client can act on, sent with its message.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function notFound(req, res) {
  res.status(404).json({ success: false, error: "Not found" });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  if (status >= 500) {
    console.error("Request failed", {
      request_id: req.requestId,
      path: req.path,
      error: err.message
    });
  }

  res.status(status).json({
    success: false,
    request_id: req.requestId,
    error: status >= 500 ? "Internal server error" : err.message
  });
}

module.exports = { HttpError, notFound, errorHandler };
