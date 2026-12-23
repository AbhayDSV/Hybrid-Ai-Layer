
"use strict";

function createDocumentWorkerSafety({
  processFn,
  extendVisibilityFn,
  acknowledgeFn,
  heartbeatMs = 30000,
  maxDurationMs = 480000,
  clock = () => Date.now(),
  timers = {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: id => clearInterval(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id)
  }
} = {}) {
  if (
    typeof processFn !== "function" ||
    typeof extendVisibilityFn !== "function" ||
    typeof acknowledgeFn !== "function"
  ) {
    throw new Error("WORKER_SAFETY_DEPENDENCIES_INVALID");
  }

  if (
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < 1000 ||
    !Number.isSafeInteger(maxDurationMs) ||
    maxDurationMs <= heartbeatMs * 2 ||
    maxDurationMs > 3600000
  ) {
    throw new Error("WORKER_SAFETY_TIMEOUT_INVALID");
  }

  let running = false;

  async function run(message) {
    if (running) {
      throw new Error("WORKER_SAFETY_ALREADY_RUNNING");
    }

    running = true;

    const controller = new AbortController();
    const startedAt = clock();

    let heartbeatError = null;
    let heartbeatPending = null;
    let stopping = false;
    let deadlineExceeded = false;

    function abortWith(error) {
      if (!controller.signal.aborted) {
        controller.abort(error);
      }
    }

    function checkHealthy() {
      if (heartbeatError) {
        throw new Error(
          "SQS_VISIBILITY_RENEWAL_FAILED",
          { cause: heartbeatError }
        );
      }

      if (
        deadlineExceeded ||
        clock() - startedAt >= maxDurationMs
      ) {
        throw new Error("DOCUMENT_PROCESSING_DEADLINE_EXCEEDED");
      }

      if (controller.signal.aborted) {
        throw new Error("DOCUMENT_PROCESSING_ABORTED");
      }
    }

    const heartbeatId = timers.setInterval(() => {
      if (
        stopping ||
        controller.signal.aborted ||
        heartbeatPending
      ) {
        return;
      }

      // Only one visibility extension may be in flight.
      heartbeatPending = Promise.resolve()
        .then(() => extendVisibilityFn(message))
        .catch(error => {
          heartbeatError = error;
          abortWith(error);
        })
        .finally(() => {
          heartbeatPending = null;
        });
    }, heartbeatMs);

    const deadlineId = timers.setTimeout(() => {
      deadlineExceeded = true;

      abortWith(
        new Error(
          "DOCUMENT_PROCESSING_DEADLINE_EXCEEDED"
        )
      );
    }, maxDurationMs);

    async function stopTimers() {
      stopping = true;

      timers.clearInterval(heartbeatId);
      timers.clearTimeout(deadlineId);

      if (heartbeatPending) {
        await heartbeatPending;
      }
    }

    try {
      // processFn MUST cooperate with AbortSignal.
      // We intentionally do not race it against a timer:
      // a timed-out promise could still commit to MongoDB.
      const result = await processFn(message, {
        signal: controller.signal,
        checkHealthy
      });

      await stopTimers();

      // The result is not acknowledged if the deadline
      // or any visibility extension failed.
      checkHealthy();

      // Acknowledge only after the processor settles.
      await acknowledgeFn(message);

      return result;
    } catch (error) {
      await stopTimers();

      // Never acknowledge on failed or uncertain work.
      throw error;
    } finally {
      running = false;
    }
  }

  return { run };
}

module.exports = {
  createDocumentWorkerSafety
};

