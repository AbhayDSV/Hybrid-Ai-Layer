const crypto = require("node:crypto");
const path = require("node:path");

const {
  PutObjectCommand,
  DeleteObjectCommand
} = require("@aws-sdk/client-s3");

// const { fileTypeFromBuffer } = {};

const { s3 } = require("../config/s3");

const {
  createDocumentMetadata,
  markDocumentUploaded,
  markDocumentFailed,
  getDocument,
  listDocuments
} = require("../repositories/document.repository");

const {
  enqueueDocumentProcessing
} = require("./document-enqueue.service");

const {
  saveAuditEvent
} = require("../repositories/audit.repository");

const ALLOWED_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};

function makeError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function validateFile(file) {
  if (!file || !file.buffer || file.size === 0) {
    throw makeError("A non-empty PDF or DOCX file is required");
  }

  const ext = path.extname(file.originalname).toLowerCase();
  const allowedType = ALLOWED_TYPES[ext.slice(1)];

  if (!allowedType) {
    throw makeError("Only PDF and DOCX files are supported");
  }

  // file-type is an ESM package.
  const { fileTypeFromBuffer } = await import("file-type");
  const detected = await fileTypeFromBuffer(file.buffer);

  if (!detected || detected.mime !== allowedType) {
    throw makeError("File contents do not match PDF/DOCX format");
  }

  return {
    contentType: allowedType,
    checksum: crypto
      .createHash("sha256")
      .update(file.buffer)
      .digest("hex")
  };
}

async function recordAudit({
  tenantId,
  requestId,
  event,
  status,
  documentId,
  reason
}) {
  return saveAuditEvent({
    tenantId,
    requestId,
    event,
    provider: "document-service",
    status,
    details: {
      ...(documentId ? { documentId } : {}),
      ...(reason ? { reason } : {})
    }
  });
}

async function uploadDocument({
  file,
  authContext,
  requestId
}) {
  const { tenantId, actorId } = authContext;

  const { contentType, checksum } = await validateFile(file);

  // Audit acceptance before mutating document storage.
  await recordAudit({
    tenantId,
    requestId,
    event: "DOCUMENT_UPLOAD_ACCEPTED",
    status: "started"
  });

  const metadata = await createDocumentMetadata({
    tenantId,
    originalName: path.basename(file.originalname),
    contentType,
    sizeBytes: file.size,
    uploadedBy: actorId,
    checksum
  });

  const documentId = metadata.documentId;

  const extension = contentType === "application/pdf"
    ? ".pdf"
    : ".docx";

  const s3Key = [
    "tenants",
    tenantId,
    "documents",
    documentId,
    `original${extension}`
  ].join("/");

  let s3Uploaded = false;
  let versionId = null;
  let metadataUpdated = false;

  try {
    const result = await s3.send(new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: s3Key,
      Body: file.buffer,
      ContentType: contentType,
      ContentLength: file.size,
      Metadata: {
        documentid: documentId,
        tenantid: tenantId,
        sha256: checksum
      }
    }));

    s3Uploaded = true;
    versionId = result.VersionId || null;

    await markDocumentUploaded({
      tenantId,
      documentId,
      s3Key,
      s3VersionId: versionId
    });

    metadataUpdated = true;

    // Register the uploaded document for future SQS dispatch.
// const outbox = await enqueueDocumentProcessing({
//   tenantId,
//   documentId,
//   documentChecksum: checksum,
//   requestId
// });
let outbox = null;

try {
  outbox = await enqueueDocumentProcessing({
    tenantId,
    documentId,
    documentChecksum: checksum,
    requestId
  });
} catch (error) {
  console.error("DOCUMENT_OUTBOX_CREATION_FAILED", {
    request_id: requestId,
    document_id: documentId,
    error_type: error.name
  });

  // Preserve the uploaded S3 object and MongoDB metadata.
  // Do not invoke S3 compensation here.
}

    await recordAudit({
      tenantId,
      requestId,
      event: "DOCUMENT_UPLOAD_COMPLETED",
      status: "success",
      documentId
    });

    // return {
    //   document_id: documentId,
    //   filename: path.basename(file.originalname),
    //   content_type: contentType,
    //   size_bytes: file.size,
    //   status: "uploaded",
    //   embedding_status: "pending"
    // };


return {
  document_id: documentId,
  filename: path.basename(file.originalname),
  content_type: contentType,
  size_bytes: file.size,
  status: "uploaded",
  embedding_status: "pending",
  processing_enqueue_status: outbox
    ? "pending"
    : "pending_recovery"
};


  } catch (error) {
    // Don't delete an object once metadata has been committed.
    // A later reconciliation process must handle audit failures.
    if (s3Uploaded && !metadataUpdated) {
      try {
        await s3.send(new DeleteObjectCommand({
          Bucket: process.env.S3_BUCKET,
          Key: s3Key,
          ...(versionId ? { VersionId: versionId } : {})
        }));
      } catch (rollbackError) {
        console.error("S3 rollback failed", {
          request_id: requestId,
          document_id: documentId,
          error_type: rollbackError.name
        });
      }
    }

    if (!metadataUpdated) {
      try {
        await markDocumentFailed({ tenantId, documentId });
      } catch (dbError) {
        console.error("Metadata failure update failed", {
          request_id: requestId,
          document_id: documentId,
          error_type: dbError.name
        });
      }
    }

    try {
      await recordAudit({
        tenantId,
        requestId,
        event: "DOCUMENT_UPLOAD_FAILED",
        status: "failed",
        documentId,
        reason: error.name
      });
    } catch (auditError) {
      console.error("Durable audit write failed", {
        request_id: requestId,
        document_id: documentId,
        error_type: auditError.name
      });
    }

    throw error;
  }
}

module.exports = {
  uploadDocument,
  getDocument,
  listDocuments,
  recordAudit,
  makeError
};
