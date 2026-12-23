
"use strict";

function parseArgs(args) {
  const options = {
    mode: null,
    tenantId: null,
    apply: false
  };

  for (const arg of args) {
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg.startsWith("--mode=")) {
      options.mode = arg.slice(7);
    } else if (arg.startsWith("--tenant-id=")) {
      options.tenantId = arg.slice(12);
    } else {
      throw new Error("INVALID_CLI_ARGUMENT");
    }
  }

  if (!["publisher", "consumer"].includes(options.mode)) {
    throw new Error("MODE_REQUIRED");
  }

  if (options.mode === "publisher") {
    if (
      !options.tenantId ||
      options.tenantId.trim() !== options.tenantId ||
      options.tenantId.length > 256
    ) {
      throw new Error("TENANT_ID_REQUIRED");
    }
  } else if (options.tenantId !== null) {
    throw new Error("CONSUMER_TENANT_ARGUMENT_NOT_ALLOWED");
  }

  return options;
}

function assertExecutionAllowed(options, env) {
  if (!options.apply) {
    return false;
  }

  if (env.AWS_REGION !== "ap-south-1") {
    throw new Error("AWS_REGION_NOT_ALLOWED");
  }

  if (options.mode === "publisher") {
    if (env.SQS_PUBLISHER_ENABLED !== "true") {
      throw new Error("SQS_PUBLISHER_DISABLED");
    }
  } else if (env.SQS_CONSUMER_ENABLED !== "true") {
    throw new Error("SQS_CONSUMER_DISABLED");
  }

  return true;
}

async function main(args = process.argv.slice(2)) {
  require("dotenv").config();

  const options = parseArgs(args);

  if (!assertExecutionAllowed(options, process.env)) {
    console.log("DOCUMENT_SQS_DRY_RUN", {
      mode: options.mode,
      tenantId: options.tenantId,
      publisherEnabled:
        process.env.SQS_PUBLISHER_ENABLED === "true",
      consumerEnabled:
        process.env.SQS_CONSUMER_ENABLED === "true"
    });

    return { status: "dry_run" };
  }

  // All real AWS/MongoDB dependencies are loaded
  // only after the explicit --apply safety gate.
  const { SQSClient } =
    require("@aws-sdk/client-sqs");

  const {
    connectMongoDB,
    closeMongoDB
  } = require("../src/config/mongodb");

  const {
    getPublisherConfig
  } = require("../src/config/sqs-publisher");

  const {
    createDocumentOutboxPublisherRuntime
  } = require(
    "../src/runtime/document-outbox-publisher.runtime"
  );

  const {
    getConsumerConfig,
    createDocumentSqsConsumerService
  } = require(
    "../src/services/document-sqs-consumer.service"
  );

  const {
    createDocumentSqsWorkerService
  } = require(
    "../src/services/document-sqs-worker.service"
  );

  const {
    createPublisherBatchRunner,
    createConsumerPollRunner
  } = require(
    "../src/runtime/document-sqs-runners"
  );

  const {
    createDocumentSqsStartup
  } = require(
    "../src/runtime/document-sqs-startup"
  );

  const {
  createBoundedSqsClient
} = require("../src/services/sqs-bounded-client");

  const region = "ap-south-1";
  const sqsClient = new SQSClient({
    region,
    // Avoid automatic SDK retries extending a
    // possibly ambiguous SendMessage attempt.
    maxAttempts: 1
  });

  let runner;

  try {
    if (options.mode === "publisher") {
      const config = getPublisherConfig();
      const db = await connectMongoDB();

      const publisher =
        createDocumentOutboxPublisherRuntime({
          db,
          sqsClient,
          config
        });

      runner = createPublisherBatchRunner({
        publisher,
        tenantId: options.tenantId,
        enabled: config.enabled,
        batchSize: Math.min(config.batchSize, 10)
      });
    } else {
      const config = getConsumerConfig();

      // Establish database connectivity before
      // receiving any live queue messages.
      await connectMongoDB();

      const worker =
        createDocumentSqsWorkerService();

   const boundedClient = createBoundedSqsClient({
  client: sqsClient
});

const consumer =
  createDocumentSqsConsumerService({
    client: boundedClient,
    worker,
    config
  });

      runner = createConsumerPollRunner({
        consumer,
        enabled: config.enabled,
        maxPolls: 10
      });
    }
  } catch (error) {
    sqsClient.destroy();
    await closeMongoDB();
    throw error;
  }

  const startup = createDocumentSqsStartup({
    runner,
    shutdownTimeoutMs: 30000,
    onSettled: async () => {
      sqsClient.destroy();
      await closeMongoDB();
    }
  });

  console.log("DOCUMENT_SQS_RUN_STARTED", {
    mode: options.mode,
    tenantId: options.tenantId
  });

  const summary = await startup.start();

  console.log("DOCUMENT_SQS_RUN_FINISHED", summary);

  return summary;
}

if (require.main === module) {
  main().catch(error => {
    console.error("DOCUMENT_SQS_RUN_FAILED", {
      code: error.code || error.message,
      type: error.name
    });

    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  assertExecutionAllowed,
  main
};


