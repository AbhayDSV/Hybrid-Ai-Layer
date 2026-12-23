
const {
  getPublisherConfig
} = require("../config/sqs-publisher");

/**
 * Coordinates the publication of ONE document
 * processing outbox message.
 *
 * Dependencies are injected deliberately:
 * - leaseRepository: MongoDB outbox lease repository
 * - sqsAdapter: SQS publishing adapter
 *
 * This service does not start automatically.
 */
function createDocumentOutboxPublisherService({
  leaseRepository,
  sqsAdapter,
  config = getPublisherConfig(),
  clock = () => new Date()
}) {
  if (!config || config.enabled !== true) {
    throw new Error("SQS_PUBLISHER_DISABLED");
  }

  if (
    config.region !== "ap-south-1" ||
    !config.queueUrl
  ) {
    throw new Error("SQS_PUBLISHER_CONFIG_INVALID");
  }

  
if (
  !leaseRepository ||
  typeof leaseRepository.claimOne !== "function" ||
  typeof leaseRepository.markDispatched !== "function" ||
  typeof leaseRepository.releaseForRetry !== "function" ||
  typeof leaseRepository.verifyLeaseOwnership !== "function"
) {
  throw new Error("OUTBOX_LEASE_REPOSITORY_REQUIRED");
}


  if (
    !sqsAdapter ||
    typeof sqsAdapter.publishOne !== "function"
  ) {
    throw new Error("SQS_ADAPTER_REQUIRED");
  }

  if (typeof clock !== "function") {
    throw new Error("CLOCK_REQUIRED");
  }

  function getNow() {
    const now = clock();

    if (
      !(now instanceof Date) ||
      !Number.isFinite(now.getTime())
    ) {
      throw new Error("INVALID_PUBLISHER_TIME");
    }

    return now;
  }

  function retryDelaySeconds(attemptNumber) {
    // Exponential backoff:
    // attempt 1: 30 seconds
    // attempt 2: 60 seconds
    // attempt 3: 120 seconds
    // attempt 4: 240 seconds
    // attempt 5+: capped at 300 seconds
    return Math.min(
      300,
      30 * Math.pow(2, attemptNumber - 1)
    );
  }

  /**
   * Publish at most one claimed outbox request.
   *
   * No matching record:
   *   { status: "idle" }
   *
   * Successful publication + DB confirmation:
   *   { status: "dispatched" }
   *
   * SQS publishing failure + released lease:
   *   { status: "retry_scheduled" }
   *
   * If SQS accepted the message but MongoDB update
   * failed, throw instead of attempting a new send.
   */
  async function publishOnePending({ tenantId }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim()
    ) {
      throw new Error("TENANT_ID_REQUIRED");
    }

    const claimed = await leaseRepository.claimOne({
      tenantId,
      leaseSeconds: config.leaseSeconds,
      maxAttempts: config.maxAttempts,
      now: getNow()
    });

    if (!claimed) {
      return {
        tenantId,
        status: "idle"
      };
    }

    // Defensive isolation check. A repository
    // violation must never reach the SQS adapter.
    if (
      claimed.tenantId !== tenantId ||
      typeof claimed.outboxId !== "string" ||
      !claimed.outboxId ||
      typeof claimed.leaseToken !== "string" ||
      !claimed.leaseToken ||
      !Number.isSafeInteger(claimed.attempts) ||
      claimed.attempts < 1 ||
      claimed.attempts > config.maxAttempts
    ) {
      throw new Error("OUTBOX_CLAIM_INVALID");
    }

  
// Re-check MongoDB ownership immediately before SQS.
//
// A stale, expired, replaced or cross-tenant lease
// must never reach the SQS publishing adapter.
//
// If MongoDB is unavailable, propagate the error.
// Do not send or release the lease based on an
// unverified ownership state.
const stillOwned = await leaseRepository.verifyLeaseOwnership({
  tenantId,
  outboxId: claimed.outboxId,
  leaseToken: claimed.leaseToken,
  attemptNumber: claimed.attempts,
  now: getNow()
});

if (stillOwned !== true) {
  throw new Error("OUTBOX_LEASE_NOT_OWNED");
}

let publishResult;

try {
  publishResult = await sqsAdapter.publishOne(claimed);

    } catch (publishError) {
      // A failed or timed-out SQS call can be
      // ambiguous. SQS may already have accepted
      // the message. Retrying may create duplicates.
      //
      // The eventual worker MUST be idempotent.
      const now = getNow();

      const released = await leaseRepository.releaseForRetry({
        tenantId,
        outboxId: claimed.outboxId,
        leaseToken: claimed.leaseToken,
        attemptNumber: claimed.attempts,
        retryDelaySeconds: retryDelaySeconds(
          claimed.attempts
        ),
        failureCode: "SQS_PUBLISH_FAILED",
        now
      });

      return {
        tenantId,
        outboxId: claimed.outboxId,
        status: "retry_scheduled",
        attempts: claimed.attempts,
        nextAttemptAt: released.nextAttemptAt,
        failureType:
          publishError?.name || "Error"
      };
    }

    // An SQS success response must match the
    // claimed record. Never mark the wrong record.
    if (
      !publishResult ||
      publishResult.tenantId !== tenantId ||
      publishResult.outboxId !== claimed.outboxId ||
      typeof publishResult.sqsMessageId !== "string" ||
      !publishResult.sqsMessageId.trim()
    ) {
      // Publication might already have occurred.
      // Leave the lease for controlled recovery.
      throw new Error("SQS_PUBLISH_RESULT_INVALID");
    }

    // IMPORTANT:
    // This call deliberately happens OUTSIDE the
    // publishing try/catch.
    //
    // If SQS accepted the message but MongoDB
    // confirmation fails, do NOT call releaseForRetry
    // as if publication had failed.
    await leaseRepository.markDispatched({
      tenantId,
      outboxId: claimed.outboxId,
      leaseToken: claimed.leaseToken,
      sqsMessageId: publishResult.sqsMessageId,
      now: getNow()
    });

    return {
      tenantId,
      outboxId: claimed.outboxId,
      status: "dispatched",
      attempts: claimed.attempts,
      sqsMessageId: publishResult.sqsMessageId
    };
  }

  return {
    publishOnePending
  };
}

module.exports = {
  createDocumentOutboxPublisherService
};

