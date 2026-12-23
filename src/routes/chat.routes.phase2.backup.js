const express = require("express");
const authenticate = require("../middleware/authenticate");
const { orchestrate } = require("../orchestration/orchestrator");

const router = express.Router();

router.post("/chat", authenticate, async (req, res) => {
  const query = req.body?.query;

  if (
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 8000
  ) {
    return res.status(400).json({
      success: false,
      request_id: req.requestId,
      error: "query must contain 1-8000 characters"
    });
  }

  try {
    const result = await orchestrate(query.trim(), req.requestId);

    return res.status(result.success ? 200 : 502).json(result);
  } catch (error) {
    console.error("Orchestration failure", {
      request_id: req.requestId,
      error_type: error.name
    });

    return res.status(500).json({
      success: false,
      request_id: req.requestId,
      error: "AI orchestration failed"
    });
  }
});

module.exports = router;