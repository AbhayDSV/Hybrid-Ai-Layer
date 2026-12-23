
const {
  connectMongoDB
} = require("../config/mongodb");

const {
  createProcessingOutboxRepository
} = require("../repositories/processing-outbox.repository");

const {
  saveAuditEvent
} = require("../repositories/audit.repository");

async function enqueueDocumentProcessing({
  tenantId,
  documentId,
  documentChecksum,
  requestId
}) {
  if (
    !tenantId ||
    !documentId ||
    !documentChecksum ||
    !requestId
  ) {
    throw new Error("INVALID_DOCUMENT_ENQUEUE_REQUEST");
  }

  const db = await connectMongoDB();

  const repository =
    createProcessingOutboxRepository(db);

  const outbox =
    await repository.createPendingProcessingRequest({
      tenantId,
      documentId,
      documentChecksum,
      requestId
    });

  await saveAuditEvent({
    tenantId,
    requestId,
    event: "DOCUMENT_PROCESSING_QUEUED",
    provider: "document-ingestion",
    status: "success",
    details: {
      documentId,
      outboxId: outbox.outboxId,
      outboxStatus: outbox.status,
      newlyCreated: outbox.created
    }
  });

  return outbox;
}

module.exports = {
  enqueueDocumentProcessing
};

