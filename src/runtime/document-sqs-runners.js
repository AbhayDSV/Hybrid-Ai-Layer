
"use strict";

const MAX_OPERATIONS = 100;

function validateLimit(value) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_OPERATIONS
  ) {
    throw new Error("RUNNER_LIMIT_INVALID");
  }
}

function createControlledRunner({
  operation,
  enabled,
  limit,
  stopOnIdle = false
}) {
  if (enabled !== true) {
    throw new Error("RUNNER_DISABLED");
  }

  if (typeof operation !== "function") {
    throw new Error("RUNNER_OPERATION_REQUIRED");
  }

  validateLimit(limit);

  let running = false;
  let stopRequested = false;

  function stop() {
    stopRequested = true;
  }

  function getStatus() {
    return {
      running,
      stopRequested
    };
  }

  async function run() {
    if (running) {
      throw new Error("RUNNER_ALREADY_RUNNING");
    }

    // Stop requests made before run() are respected.
    running = true;

    const summary = {
      attempted: 0,
      completed: 0,
      idle: 0,
      stopped: false
    };

    try {
      while (
        summary.attempted < limit &&
        !stopRequested
      ) {
        // Exactly one operation is awaited at a time.
        // No unbounded parallel work.
        const result = await operation();

        summary.attempted++;

        if (!result || typeof result.status !== "string") {
          throw new Error("RUNNER_RESULT_INVALID");
        }

        if (result.status === "idle") {
          summary.idle++;

          if (stopOnIdle) {
            break;
          }
        } else {
          summary.completed++;
        }
      }

      summary.stopped = stopRequested;
      return summary;
    } finally {
      running = false;
    }
  }

  return {
    run,
    stop,
    getStatus
  };
}

function createPublisherBatchRunner({
  publisher,
  tenantId,
  enabled = false,
  batchSize = 10
} = {}) {
  if (enabled !== true) {
    throw new Error("SQS_PUBLISHER_DISABLED");
  }

  if (
    !publisher ||
    typeof publisher.publishOnePending !== "function"
  ) {
    throw new Error("PUBLISHER_SERVICE_REQUIRED");
  }

  if (
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    tenantId.length > 256
  ) {
    throw new Error("TENANT_ID_REQUIRED");
  }

  // A batch is tenant-scoped. Never discover tenants
  // or iterate over all tenants automatically.
  return createControlledRunner({
    enabled,
    limit: batchSize,
    stopOnIdle: true,
    operation: async () => {
      const result = await publisher.publishOnePending({
        tenantId
      });

      if (
        !result ||
        result.tenantId !== tenantId ||
        ![
          "idle",
          "dispatched",
          "retry_scheduled"
        ].includes(result.status)
      ) {
        throw new Error("PUBLISHER_RESULT_INVALID");
      }

      return result;
    }
  });
}

function createConsumerPollRunner({
  consumer,
  enabled = false,
  maxPolls = 10
} = {}) {
  if (enabled !== true) {
    throw new Error("SQS_CONSUMER_DISABLED");
  }

  if (
    !consumer ||
    typeof consumer.pollOnce !== "function"
  ) {
    throw new Error("CONSUMER_SERVICE_REQUIRED");
  }

  return createControlledRunner({
    enabled,
    limit: maxPolls,
    stopOnIdle: false,
    operation: async () => {
      const result = await consumer.pollOnce();

      if (
        !result ||
        !["idle", "acknowledged"].includes(result.status)
      ) {
        throw new Error("CONSUMER_RESULT_INVALID");
      }

      return result;
    }
  });
}

module.exports = {
  createPublisherBatchRunner,
  createConsumerPollRunner
};

