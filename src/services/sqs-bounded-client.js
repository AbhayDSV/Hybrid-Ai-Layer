
"use strict";

const {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand
} = require("@aws-sdk/client-sqs");

const DEFAULT_TIMEOUTS = Object.freeze({
  receiveMs: 25000,
  deleteMs: 10000,
  visibilityMs: 10000
});

function createBoundedSqsClient({
  client,
  timeouts = DEFAULT_TIMEOUTS
} = {}) {
  if (!client || typeof client.send !== "function") {
    throw new Error("BOUNDED_SQS_CLIENT_REQUIRED");
  }

  const {
    receiveMs,
    deleteMs,
    visibilityMs
  } = timeouts;

  for (const timeout of [
    receiveMs,
    deleteMs,
    visibilityMs
  ]) {
    if (
      !Number.isSafeInteger(timeout) ||
      timeout < 1000 ||
      timeout > 60000
    ) {
      throw new Error("SQS_TIMEOUT_CONFIG_INVALID");
    }
  }

  function deadlineFor(command) {
    if (command instanceof ReceiveMessageCommand) {
      const waitSeconds =
        command.input.WaitTimeSeconds ?? 0;

      if (
        !Number.isInteger(waitSeconds) ||
        waitSeconds < 0 ||
        waitSeconds > 20
      ) {
        throw new Error("SQS_WAIT_TIME_INVALID");
      }

      // Allow enough time for SQS long polling.
      if (receiveMs <= waitSeconds * 1000) {
        throw new Error(
          "SQS_RECEIVE_TIMEOUT_TOO_SHORT"
        );
      }

      return receiveMs;
    }

    if (command instanceof DeleteMessageCommand) {
      return deleteMs;
    }

    if (
      command instanceof
      ChangeMessageVisibilityCommand
    ) {
      return visibilityMs;
    }

    throw new Error("SQS_COMMAND_NOT_ALLOWED");
  }

  async function send(command) {
    const timeoutMs = deadlineFor(command);
    const controller = new AbortController();

    let timer;

    // Promise.race bounds the application's wait
    // even if a custom client ignores cancellation.
    // AbortSignal also requests actual cancellation
    // from the AWS SDK.
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();

        const error = new Error("SQS_REQUEST_TIMEOUT");
        error.code = "SQS_REQUEST_TIMEOUT";
        error.command = command.constructor.name;

        reject(error);
      }, timeoutMs);
    });

    try {
      return await Promise.race([
        Promise.resolve().then(() =>
          client.send(command, {
            abortSignal: controller.signal
          })
        ),
        timeout
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { send };
}

module.exports = {
  createBoundedSqsClient
};

