
"use strict";

function createDocumentSqsStartup({
  runner,
  signals = process,
  logger = console,
  shutdownTimeoutMs = 30000,
  onSettled = async () => {}
} = {}) {
  if (
    !runner ||
    typeof runner.run !== "function" ||
    typeof runner.stop !== "function"
  ) {
    throw new Error("STARTUP_RUNNER_REQUIRED");
  }

  if (
    !Number.isSafeInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs < 1000 ||
    shutdownTimeoutMs > 120000
  ) {
    throw new Error("SHUTDOWN_TIMEOUT_INVALID");
  }

  if (
    !signals ||
    typeof signals.on !== "function" ||
    typeof signals.removeListener !== "function" ||
    typeof onSettled !== "function"
  ) {
    throw new Error("STARTUP_DEPENDENCIES_INVALID");
  }

  let started = false;
  let stopping = false;
  let finished = false;
  let runPromise = null;

  async function waitForStop() {
    if (!runPromise) {
      return { status: "not_started" };
    }

    if (finished) {
      return { status: "settled" };
    }

    let timer;

    // Both successful and failed operations count as
    // settled. The original error still propagates
    // through runPromise to the caller.
    const completion = runPromise.then(
      () => ({ status: "settled" }),
      () => ({ status: "settled" })
    );

    try {
      return await Promise.race([
        completion,
        new Promise(resolve => {
          timer = setTimeout(
            () => resolve({ status: "timeout" }),
            shutdownTimeoutMs
          );
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function requestStop() {
    if (!started) {
      return { status: "not_started" };
    }

    if (!stopping) {
      stopping = true;
      runner.stop();
    }

    return { status: "stop_requested" };
  }

  function handleSignal(signal) {
    logger.warn("DOCUMENT_SQS_SHUTDOWN_REQUESTED", {
      signal
    });

    requestStop();

    void waitForStop().then(result => {
      if (result.status === "timeout") {
        logger.error("DOCUMENT_SQS_SHUTDOWN_TIMEOUT", {
          shutdownTimeoutMs
        });

        // Do not report a clean shutdown.
        // Do not close a resource still in use.
        signals.exitCode = 1;
      }
    }).catch(error => {
      logger.error("DOCUMENT_SQS_SHUTDOWN_ERROR", {
        error: error.message
      });
      signals.exitCode = 1;
    });
  }

  function removeSignals() {
    signals.removeListener("SIGINT", onSigint);
    signals.removeListener("SIGTERM", onSigterm);
  }

  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");

  function start() {
    if (started) {
      throw new Error("STARTUP_ALREADY_STARTED");
    }

    started = true;

    signals.on("SIGINT", onSigint);
    signals.on("SIGTERM", onSigterm);

    runPromise = (async () => {
      try {
        return await runner.run();
      } finally {
        // Cleanup occurs only after runner.run settles.
        // A timeout alone does not trigger cleanup.
        finished = true;
        removeSignals();
        await onSettled();
      }
    })();

    return runPromise;
  }

  function getStatus() {
    return {
      started,
      stopping,
      finished
    };
  }

  return {
    start,
    requestStop,
    waitForStop,
    getStatus
  };
}

module.exports = {
  createDocumentSqsStartup
};

