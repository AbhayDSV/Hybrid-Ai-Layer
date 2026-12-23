
"use strict";

/**
 * Read-only reconciliation after an uncertain
 * MongoDB transaction outcome.
 *
 * Never changes document state or chunks.
 */
async function reconcileProcessingCommit({
  tenantId,
  documentId,
  token,
  getDocumentFn
}) {
  if (
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof documentId !== "string" ||
    !documentId.trim() ||
    typeof token !== "string" ||
    !token.trim() ||
    typeof getDocumentFn !== "function"
  ) {
    throw new Error("COMMIT_RECONCILIATION_INPUT_INVALID");
  }

  const document = await getDocumentFn(
    tenantId,
    documentId
  );

  if (!document) {
    return { status: "unconfirmed" };
  }

  if (
    document.tenantId !== tenantId ||
    document.documentId !== documentId
  ) {
    throw new Error(
      "COMMIT_RECONCILIATION_IDENTITY_MISMATCH"
    );
  }

  if (
    document.status === "processed" &&
    document.embeddingStatus === "completed" &&
    document.lastProcessingToken === token &&
    Number.isSafeInteger(document.chunkCount) &&
    document.chunkCount > 0
  ) {
    return {
      status: "confirmed",
      documentId,
      chunkCount: document.chunkCount,
      embeddingModel: document.embeddingModel,
      dimensions: document.embeddingDimensions
    };
  }

  if (
    document.lastProcessingToken &&
    document.lastProcessingToken !== token
  ) {
    return { status: "different_owner" };
  }

  if (
    document.status === "processing" &&
    document.processingToken !== token
  ) {
    return { status: "different_owner" };
  }

  return { status: "unconfirmed" };
}

module.exports = {
  reconcileProcessingCommit
};

