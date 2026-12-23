"use strict";

// Long-running document worker. Runs two independent loops until
// stop() is called:
//
// - dispatch loop: every few seconds
//     1. recovers documents whose processing lease expired
//        (a crashed worker) so SQS redelivery can retry them,
//     2. reconciles uploaded documents (completes the outbox
//        audit the publisher requires),
//     3. publishes due outbox records to SQS, per tenant.
// - consume loop: long-polls SQS and processes one document
//   at a time.
//
// All AWS/MongoDB work is injected, so this module only owns the
// scheduling, error isolation and shutdown behaviour.

const DEFAULTS = Object.freeze({
  dispatchIntervalMs: 5000,
  errorBackoffMs: 5000,
  publishBatchSize: 10
});

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name}_INVALID`);
  }

  return value;
}

function createDocumentWorker({
  findWork,
  reconcileTenant,
  publishOne,
  recoverExpired,
  pollOnce,
  logger = console,
  dispatchIntervalMs = DEFAULTS.dispatchIntervalMs,
  errorBackoffMs = DEFAULTS.errorBackoffMs,
  publishBatchSize = DEFAULTS.publishBatchSize
} = {}) {
  for (const [name, fn] of Object.entries({
    findWork,
    reconcileTenant,
    publishOne,
    recoverExpired,
    pollOnce
  })) {
    if (typeof fn !== "function") {
      throw new Error(`DOCUMENT_WORKER_${name.toUpperCase()}_REQUIRED`);
    }
  }

  positiveInteger(dispatchIntervalMs, "DISPATCH_INTERVAL_MS");
  positiveInteger(errorBackoffMs, "ERROR_BACKOFF_MS");
  positiveInteger(publishBatchSize, "PUBLISH_BATCH_SIZE");

  let stopping = false;
  let runPromise = null;
  const sleepers = new Set();

  // A sleep that stop() can cut short.
  function sleep(ms) {
    if (stopping) return Promise.resolve();

    return new Promise(resolve => {
      const sleeper = () => {
        clearTimeout(timer);
        sleepers.delete(sleeper);
        resolve();
      };

      const timer = setTimeout(sleeper, ms);
      sleepers.add(sleeper);
    });
  }

  function errorCode(error) {
    return error?.code || error?.message || "UNKNOWN_ERROR";
  }

  async function recoverDocuments(expired) {
    for (const document of expired) {
      if (stopping) return;

      try {
        const result = await recoverExpired(document);

        if (result?.status === "recovered_for_review") {
          logger.warn("DOCUMENT_WORKER_LEASE_RECOVERED", {
            tenantId: document.tenantId,
            documentId: document.documentId
          });
        }
      } catch (error) {
        logger.error("DOCUMENT_WORKER_RECOVERY_FAILED", {
          tenantId: document.tenantId,
          documentId: document.documentId,
          error: errorCode(error)
        });
      }
    }
  }

  async function dispatchTenant(tenantId) {
    await reconcileTenant(tenantId);

    for (let sent = 0; sent < publishBatchSize && !stopping; sent++) {
      const result = await publishOne(tenantId);

      if (result?.status === "dispatched") {
        logger.log("DOCUMENT_WORKER_DISPATCHED", { tenantId });
      } else if (result?.status === "retry_scheduled") {
        logger.warn("DOCUMENT_WORKER_DISPATCH_RETRY_SCHEDULED", { tenantId });
      } else {
        return;
      }
    }
  }

  async function dispatchCycle() {
    const work = await findWork();

    await recoverDocuments(work?.expired || []);

    // One tenant's failure never blocks another tenant.
    for (const tenantId of work?.tenants || []) {
      if (stopping) return;

      try {
        await dispatchTenant(tenantId);
      } catch (error) {
        logger.error("DOCUMENT_WORKER_DISPATCH_FAILED", {
          tenantId,
          error: errorCode(error)
        });
      }
    }
  }

  async function dispatchLoop() {
    while (!stopping) {
      try {
        await dispatchCycle();
      } catch (error) {
        logger.error("DOCUMENT_WORKER_DISPATCH_CYCLE_FAILED", {
          error: errorCode(error)
        });
      }

      await sleep(dispatchIntervalMs);
    }
  }

  async function consumeLoop() {
    while (!stopping) {
      try {
        const result = await pollOnce();

        if (result?.status === "acknowledged") {
          logger.log("DOCUMENT_WORKER_MESSAGE_HANDLED", {
            workerStatus: result.workerStatus,
            messageId: result.messageId
          });
        }
      } catch (error) {
        // The SQS message is not deleted, so it becomes visible
        // again and is retried (or moves to the dead-letter queue).
        logger.error("DOCUMENT_WORKER_MESSAGE_FAILED", {
          error: errorCode(error)
        });

        await sleep(errorBackoffMs);
      }
    }
  }

  function start() {
    if (runPromise) {
      throw new Error("DOCUMENT_WORKER_ALREADY_STARTED");
    }

    runPromise = Promise.all([dispatchLoop(), consumeLoop()]).then(() => ({
      status: "stopped"
    }));

    return runPromise;
  }

  // Lets in-flight work finish; the loops exit at their next check.
  function stop() {
    stopping = true;

    for (const wake of [...sleepers]) {
      wake();
    }

    return runPromise || Promise.resolve({ status: "not_started" });
  }

  return Object.freeze({
    start,
    stop,
    isStopping: () => stopping
  });
}

module.exports = {
  createDocumentWorker,
  DOCUMENT_WORKER_DEFAULTS: DEFAULTS
};
