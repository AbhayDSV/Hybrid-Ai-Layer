
"use strict";

const crypto = require("node:crypto");
const { GetObjectCommand } = require("@aws-sdk/client-s3");

const { s3 } = require("../config/s3");
const {
  connectMongoDB,
  getMongoClient
} = require("../config/mongodb");

const {
  getDocument
} = require("../repositories/document.repository");

const {
  createDocumentProcessingLeaseRepository
} = require(
  "../repositories/document-processing-lease.repository"
);

const {
  createFencedDocumentCommitRepository
} = require(
  "../repositories/fenced-document-commit.repository"
);

const {
  extractDocument
} = require("./document-extractor");

const { splitText } = require("./text-chunker");
const { embedTexts } = require("../providers/embedding.provider");
const { saveAuditEvent } = require("../repositories/audit.repository");

const {
  reconcileProcessingCommit
} = require(
  "./processing-commit-reconciliation.service"
);

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_CHUNKS = 1000;
const BATCH_SIZE = 8;

const LEASE_SECONDS = 600;
const HEARTBEAT_MS = 60000;

function createDocumentProcessor({
  getDocumentFn = getDocument,
  leaseRepositoryFactory =
    createDocumentProcessingLeaseRepository,
  commitRepositoryFactory =
    createFencedDocumentCommitRepository,
  connectFn = connectMongoDB,
  getClientFn = getMongoClient,
  s3Client = s3,
  extractFn = extractDocument,
  splitFn = splitText,
  embedFn = embedTexts,
  auditFn = saveAuditEvent,
  timers = {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: id => clearInterval(id)
  },
  clock = () => new Date()
} = {}) {
  async function processDocument({
    tenantId,
    documentId,
    requestId,
    signal
  }) {
    if (
      typeof tenantId !== "string" ||
      !tenantId.trim() ||
      typeof documentId !== "string" ||
      !documentId.trim() ||
      typeof requestId !== "string" ||
      !requestId.trim()
    ) {
      throw new Error("DOCUMENT_PROCESSING_IDENTITY_INVALID");
    }

    // Cancellation is cooperative.
    // Never abandon a potentially committing
    // MongoDB transaction.
    function assertNotAborted() {
      if (signal?.aborted) {
        throw new Error(
          "DOCUMENT_PROCESSING_ABORTED",
          { cause: signal.reason }
        );
      }
    }

    assertNotAborted();

    const startedAt = Date.now();

    const audit = async (
      event,
      status,
      details = {}
    ) => {
      await auditFn({
        tenantId,
        requestId,
        event,
        provider: "rag",
        model: process.env.EMBEDDING_MODEL,
        status,
        durationMs: Date.now() - startedAt,
        details: {
          documentId,
          ...details
        }
      });
    };

    const db = await connectFn();
    const client = getClientFn();

    const leases = leaseRepositoryFactory(db);
    const commits = commitRepositoryFactory({
      db,
      client
    });

    assertNotAborted();

    const document = await getDocumentFn(
      tenantId,
      documentId
    );

    assertNotAborted();

    if (!document || !document.s3Key) {
      throw new Error(
        "DOCUMENT_NOT_FOUND_OR_NOT_UPLOADED"
      );
    }

    if (
      document.tenantId !== tenantId ||
      document.documentId !== documentId
    ) {
      throw new Error("DOCUMENT_IDENTITY_MISMATCH");
    }

    if (
      !["uploaded", "processing_failed"].includes(
        document.status
      )
    ) {
      throw new Error(
        "DOCUMENT_NOT_READY_FOR_PROCESSING"
      );
    }

    assertNotAborted();

    const lease = await leases.claimFresh({
      tenantId,
      documentId,
      now: clock(),
      leaseSeconds: LEASE_SECONDS
    });

    if (!lease) {
      throw new Error(
        "DOCUMENT_PROCESSING_ALREADY_STARTED"
      );
    }

    let heartbeatFailure = null;
    let heartbeatPending = null;
    let heartbeatStopped = false;
    let committed = false;
    let commitAttempted = false;

    function assertHeartbeatHealthy() {
      if (heartbeatFailure) {
        throw new Error(
          "PROCESSING_LEASE_RENEWAL_FAILED",
          { cause: heartbeatFailure }
        );
      }
    }

    async function renewOwnership() {
      assertHeartbeatHealthy();

      const renewed = await leases.renew({
        tenantId,
        documentId,
        token: lease.token,
        now: clock(),
        leaseSeconds: LEASE_SECONDS
      });

      if (!renewed) {
        throw new Error(
          "PROCESSING_LEASE_NOT_OWNED"
        );
      }
    }

    const heartbeatId = timers.setInterval(() => {
      if (
        heartbeatStopped ||
        heartbeatFailure ||
        heartbeatPending
      ) {
        return;
      }

      heartbeatPending = leases.renew({
        tenantId,
        documentId,
        token: lease.token,
        now: clock(),
        leaseSeconds: LEASE_SECONDS
      })
        .then(renewed => {
          if (!renewed) {
            throw new Error(
              "PROCESSING_LEASE_NOT_OWNED"
            );
          }
        })
        .catch(error => {
          heartbeatFailure = error;
        })
        .finally(() => {
          heartbeatPending = null;
        });
    }, HEARTBEAT_MS);

    async function stopHeartbeat() {
      heartbeatStopped = true;
      timers.clearInterval(heartbeatId);

      if (heartbeatPending) {
        await heartbeatPending;
      }
    }

    try {
      await audit(
        "DOCUMENT_PROCESSING_STARTED",
        "started"
      );

      assertHeartbeatHealthy();
      assertNotAborted();

      // S3 supports AbortSignal.
      const response = await s3Client.send(
        new GetObjectCommand({
          Bucket: document.s3Bucket,
          Key: document.s3Key,
          ...(document.s3VersionId
            ? { VersionId: document.s3VersionId }
            : {})
        }),
        signal
          ? { abortSignal: signal }
          : undefined
      );

      assertNotAborted();

      if (
        response.ContentLength &&
        response.ContentLength > MAX_SOURCE_BYTES
      ) {
        throw new Error("DOCUMENT_TOO_LARGE");
      }

      const bytes =
        await response.Body.transformToByteArray();

      assertNotAborted();

      if (bytes.length > MAX_SOURCE_BYTES) {
        throw new Error("DOCUMENT_TOO_LARGE");
      }

      const buffer = Buffer.from(bytes);

      const checksum = crypto
        .createHash("sha256")
        .update(buffer)
        .digest("hex");

      if (
        !document.checksumSha256 ||
        checksum !== document.checksumSha256
      ) {
        throw new Error(
          "DOCUMENT_CHECKSUM_MISMATCH"
        );
      }

      await renewOwnership();
      assertNotAborted();

      const pages = await extractFn(
        buffer,
        document.contentType
      );

      assertNotAborted();

      await audit(
        "DOCUMENT_TEXT_EXTRACTED",
        "success",
        {
          pageCount: pages.length
        }
      );

      await renewOwnership();
      assertNotAborted();

      const chunks = splitFn(
        pages,
        Number(process.env.RAG_CHUNK_SIZE || 1000),
        Number(process.env.RAG_CHUNK_OVERLAP || 150)
      );

      assertNotAborted();

      if (
        !chunks.length ||
        chunks.length > MAX_CHUNKS
      ) {
        throw new Error("INVALID_CHUNK_COUNT");
      }

      await audit(
        "DOCUMENT_CHUNKS_CREATED",
        "success",
        {
          chunkCount: chunks.length
        }
      );

      const embeddedChunks = [];
      let dimensions = null;
      let embeddingModel = null;

      for (
        let i = 0;
        i < chunks.length;
        i += BATCH_SIZE
      ) {
        assertNotAborted();
        await renewOwnership();
        assertNotAborted();

        const batch = chunks.slice(
          i,
          i + BATCH_SIZE
        );

        const embedded = await embedFn(
          batch.map(chunk => chunk.text)
        );

        assertNotAborted();

        if (
          dimensions !== null &&
          dimensions !== embedded.dimensions
        ) {
          throw new Error(
            "INCONSISTENT_EMBEDDING_DIMENSIONS"
          );
        }

        dimensions = embedded.dimensions;
        embeddingModel = embedded.model;

        batch.forEach((chunk, index) => {
          embeddedChunks.push({
            ...chunk,
            embedding: embedded.vectors[index]
          });
        });

        assertHeartbeatHealthy();
        assertNotAborted();
      }

      await audit(
        "DOCUMENT_EMBEDDINGS_GENERATED",
        "success",
        {
          provider: "ollama",
          embeddingModel,
          dimensions,
          chunkCount: embeddedChunks.length
        }
      );

      // Stop lease heartbeat updates before
      // the final transaction ownership check.
      await stopHeartbeat();

      assertHeartbeatHealthy();
      assertNotAborted();

      await renewOwnership();

      assertNotAborted();

      // Mark attempted before the transaction.
      // The commit may succeed even if MongoDB's
      // acknowledgment is lost.
      commitAttempted = true;

      await commits.commitProcessed({
        tenantId,
        documentId,
        token: lease.token,
        chunks: embeddedChunks,
        embeddingModel,
        dimensions
      });

      committed = true;

      // These audit events happen after commit.
      // A failed audit must not reset a
      // successfully processed document.
      await audit(
        "DOCUMENT_CHUNKS_STORED",
        "success",
        {
          chunkCount: embeddedChunks.length
        }
      );

      await audit(
        "DOCUMENT_PROCESSING_COMPLETED",
        "success",
        {
          chunkCount: embeddedChunks.length,
          embeddingModel,
          dimensions
        }
      );

      return {
        document_id: documentId,
        status: "processed",
        page_count: pages.length,
        chunk_count: embeddedChunks.length,
        embedding_model: embeddingModel,
        embedding_dimensions: dimensions,
        processing_time_ms: Date.now() - startedAt
      };
    } catch (error) {
      await stopHeartbeat();

      // MongoDB may have committed even if
      // its acknowledgment was lost.
      if (commitAttempted && !committed) {
        let reconciliation;

        try {
          reconciliation =
            await reconcileProcessingCommit({
              tenantId,
              documentId,
              token: lease.token,
              getDocumentFn
            });
        } catch (reconciliationError) {
          console.error(
            "PROCESSING_COMMIT_RECONCILIATION_FAILED",
            {
              request_id: requestId,
              error_type: reconciliationError.name
            }
          );

          // Transaction result is uncertain.
          // Never mark the document as failed.
          throw error;
        }

        if (reconciliation.status === "confirmed") {
          return {
            document_id: documentId,
            status: "processed",
            chunk_count: reconciliation.chunkCount,
            embedding_model:
              reconciliation.embeddingModel,
            embedding_dimensions:
              reconciliation.dimensions,
            processing_time_ms:
              Date.now() - startedAt,
            reconciled: true
          };
        }

        console.error(
          "PROCESSING_COMMIT_OUTCOME_UNCONFIRMED",
          {
            request_id: requestId,
            document_id: documentId,
            outcome: reconciliation.status
          }
        );

        // Do not overwrite a potentially committed
        // transaction or another worker's state.
        throw error;
      }

      // Normal failure before commit.
      // Only the current lease owner can finalize.
      if (!committed) {
        try {
          await leases.finalize({
            tenantId,
            documentId,
            token: lease.token,
            now: clock(),
            outcome: "processing_failed",
            reason: error.name || "Error"
          });

          await audit(
            "DOCUMENT_PROCESSING_FAILED",
            "failed",
            {
              errorType: error.name || "Error"
            }
          );
        } catch (recoveryError) {
          console.error(
            "DOCUMENT_PROCESSING_FAILURE_FINALIZATION_ERROR",
            {
              request_id: requestId,
              error_type: recoveryError.name,
              error_code: recoveryError.message
            }
          );
        }
      }

      throw error;
    } finally {
      await stopHeartbeat();
    }
  }

  return {
    processDocument
  };
}

const defaultProcessor = createDocumentProcessor();

module.exports = {
  processDocument: defaultProcessor.processDocument,
  createDocumentProcessor
};
