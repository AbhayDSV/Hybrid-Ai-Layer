
require("dotenv").config();

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const {
  createDocumentRecoveryRepository
} = require("../src/repositories/document-recovery.repository");

const {
  reconcileDocumentOutbox
} = require("../src/services/document-reconciliation.service");

function parseArgs(args) {
  const options = {
    tenantId: null,
    apply: false,
    limit: 10,
    afterId: null
  };

  const allowed = new Set([
    "--tenant",
    "--limit",
    "--after-id",
    "--apply"
  ]);

  const seen = new Set();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (!allowed.has(arg) || seen.has(arg)) {
      throw new Error(`INVALID_ARGUMENT: ${arg}`);
    }

    seen.add(arg);

    if (arg === "--apply") {
      options.apply = true;
      continue;
    }

    const value = args[++i];

    if (!value || value.startsWith("--")) {
      throw new Error(`MISSING_VALUE: ${arg}`);
    }

    if (arg === "--tenant") {
      options.tenantId = value;
    }

    if (arg === "--limit") {
      const limit = Number(value);

      if (
        !/^[0-9]+$/.test(value) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 50
      ) {
        throw new Error("INVALID_RECOVERY_LIMIT");
      }

      options.limit = limit;
    }

    if (arg === "--after-id") {
      if (!/^[a-f0-9]{24}$/i.test(value)) {
        throw new Error("INVALID_RECOVERY_CURSOR");
      }

      options.afterId = value;
    }
  }

  if (
    !options.tenantId ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(options.tenantId)
  ) {
    throw new Error("VALID_TENANT_ID_REQUIRED");
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  try {
    const db = await connectMongoDB();

    if (!options.apply) {
      const repository =
        createDocumentRecoveryRepository(db);

      const result =
        await repository.findRecoveryCandidates({
          tenantId: options.tenantId,
          limit: options.limit,
          afterId: options.afterId
        });

      console.log(JSON.stringify({
        mode: "dry_run",
        tenantId: options.tenantId,
        eligibleCandidates: result.candidates.length,
        nextCursor: result.nextCursor,
        note: "No outbox records were created."
      }, null, 2));

      return;
    }

    const result = await reconcileDocumentOutbox({
      tenantId: options.tenantId,
      limit: options.limit,
      afterId: options.afterId
    });

    console.log(JSON.stringify({
      mode: "apply",
      ...result
    }, null, 2));

    if (result.failed > 0) {
      process.exitCode = 1;
    }

  } finally {
    await closeMongoDB();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error("DOCUMENT_RECONCILIATION_CLI_FAILED", {
      error_type: error.name,
      error_message: error.message
    });

    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs
};

