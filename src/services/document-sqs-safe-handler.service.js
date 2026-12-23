
"use strict";

const {
  createDocumentWorkerSafety
} = require("./document-worker-safety.service");

/**
 * Handles ONE already-received SQS message.
 *
 * This module does not create an AWS client,
 * poll a queue, or enable the live consumer.
 *
 * processMessageFn must forward context.signal
 * to the underlying document processor.
 */
function createDocumentSqsSafeHandler({
  processMessageFn,
  extendVisibilityFn,
  deleteMessageFn,
  confirmSuccessFn,
  heartbeatMs = 30000,
  maxDurationMs = 480000,
  clock,
  timers
} = {}) {
  for (const fn of [
    processMessageFn,
    extendVisibilityFn,
    deleteMessageFn,
    confirmSuccessFn
  ]) {
    if (typeof fn !== "function") {
      throw new Error("SAFE_HANDLER_DEPENDENCY_INVALID");
    }
  }

  const safety = createDocumentWorkerSafety({
    processFn: async (message, context) => {
      context.checkHealthy();

      const result = await processMessageFn(
        message,
        context
      );

      context.checkHealthy();

      // The caller must explicitly confirm that
      // this result is safe to acknowledge.
      const confirmed = await confirmSuccessFn(
        result,
        message
      );

      context.checkHealthy();

      if (confirmed !== true) {
        throw new Error(
          "DOCUMENT_PROCESSING_NOT_CONFIRMED"
        );
      }

      return result;
    },

    extendVisibilityFn: async message => {
      await extendVisibilityFn(message);
    },

    acknowledgeFn: async message => {
      // The underlying boundary calls this only
      // after the processor settles successfully.
      await deleteMessageFn(message);
    },

    heartbeatMs,
    maxDurationMs,
    ...(clock ? { clock } : {}),
    ...(timers ? { timers } : {})
  });

  return {
    handleMessage(message) {
      if (
        !message ||
        typeof message !== "object" ||
        typeof message.ReceiptHandle !== "string" ||
        !message.ReceiptHandle
      ) {
        throw new Error("SQS_RECEIPT_HANDLE_INVALID");
      }

      return safety.run(message);
    }
  };
}

module.exports = {
  createDocumentSqsSafeHandler
};

