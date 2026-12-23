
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
    requestId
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

    const startedAt = Date.now();

    const audit = async (event, status, details = {}) => {
      await auditFn({
        tenantId,
        requestId,
        event,
        provider: "rag",
        model: process.env.EMBEDDING_MODEL,
        status,
        durationMs: Date.now() - startedAt,
        details: { documentId, ...details }
      });
    };

    const db = await connectFn();
    const client = getClientFn();

    const leases = leaseRepositoryFactory(db);
    const commits = commitRepositoryFactory({ db, client });

    const document = await getDocumentFn(
      tenantId,
      documentId
    );

    if (!document || !document.s3Key) {
      throw new Error("DOCUMENT_NOT_FOUND_OR_NOT_UPLOADED");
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
      throw new Error("DOCUMENT_NOT_READY_FOR_PROCESSING");
    }

    const lease = await leases.claimFresh({
      tenantId,
      documentId,
      now: clock(),
      leaseSeconds: LEASE_SECONDS
    });

    if (!lease) {
      throw new Error("DOCUMENT_PROCESSING_ALREADY_STARTED");
    }

    let heartbeatFailure = null;
    let heartbeatPending = null;
    let heartbeatStopped = false;
    let committed = false;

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
        throw new Error("PROCESSING_LEASE_NOT_OWNED");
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
      }).then(renewed => {
        if (!renewed) {
          throw new Error("PROCESSING_LEASE_NOT_OWNED");
        }
      }).catch(error => {
        heartbeatFailure = error;
      }).finally(() => {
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
      await audit("DOCUMENT_PROCESSING_STARTED", "started");

      assertHeartbeatHealthy();

      const response = await s3Client.send(
        new GetObjectCommand({
          Bucket: document.s3Bucket,
          Key: document.s3Key,
          ...(document.s3VersionId
            ? { VersionId: document.s3VersionId }
            : {})
        })
      );

      if (
        response.ContentLength &&
        response.ContentLength > MAX_SOURCE_BYTES
      ) {
        throw new Error("DOCUMENT_TOO_LARGE");
      }

      const bytes = await response.Body.transformToByteArray();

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
        throw new Error("DOCUMENT_CHECKSUM_MISMATCH");
      }

      await renewOwnership();

      const pages = await extractFn(
        buffer,
        document.contentType
      );

      await audit("DOCUMENT_TEXT_EXTRACTED", "success", {
        pageCount: pages.length
      });

      await renewOwnership();

      const chunks = splitFn(
        pages,
        Number(process.env.RAG_CHUNK_SIZE || 1000),
        Number(process.env.RAG_CHUNK_OVERLAP || 150)
      );

      if (
        !chunks.length ||
        chunks.length > MAX_CHUNKS
      ) {
        throw new Error("INVALID_CHUNK_COUNT");
      }

      await audit("DOCUMENT_CHUNKS_CREATED", "success", {
        chunkCount: chunks.length
      });

      const embeddedChunks = [];
      let dimensions = null;
      let embeddingModel = null;

      for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
        await renewOwnership();

        const batch = chunks.slice(i, i + BATCH_SIZE);

        const embedded = await embedFn(
          batch.map(chunk => chunk.text)
        );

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

      // Stop timer updates before the transactional
      // ownership check and final commit.
      await stopHeartbeat();

      assertHeartbeatHealthy();
      await renewOwnership();

      // Atomic transaction:
      // ownership check + chunks + document completion.
      // A stale owner must not persist new chunks.
      await commits.commitProcessed({
        tenantId,
        documentId,
        token: lease.token,
        chunks: embeddedChunks,
        embeddingModel,
        dimensions
      });

      committed = true;

      // These audits happen after commit. If they fail,
      // the document must NOT be marked failed again.
      await audit("DOCUMENT_CHUNKS_STORED", "success", {
        chunkCount: embeddedChunks.length
      });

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

      // Never overwrite successful processing.
      // Never fail a document owned by another worker.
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
            { errorType: error.name || "Error" }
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

  return { processDocument };
}

const defaultProcessor = createDocumentProcessor();

module.exports = {
  processDocument: defaultProcessor.processDocument,
  createDocumentProcessor
};
