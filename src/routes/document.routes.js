const express = require("express");
const multer = require("multer");

const authenticate = require("../middleware/authenticate");
const tenantContext = require("../middleware/tenant-context");

const {
  uploadDocument,
  getDocument,
  listDocuments,
  recordAudit
} = require("../services/document.service");

const router = express.Router();

const MAX_FILE_SIZE = 10 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1,
    fields: 0,
    parts: 1
  }
});

router.use(authenticate);
router.use(tenantContext);

function authorize(permission) {
  return (req, res, next) => {
    if (!req.authContext.permissions.includes(permission)) {
      return res.status(403).json({
        success: false,
        request_id: req.requestId,
        error: "Forbidden"
      });
    }

    next();
  };
}

// POST /api/documents/upload
router.post(
  "/upload",
  authorize("documents:upload"),
  (req, res, next) => {
    upload.single("file")(req, res, error => {
      if (!error) return next();

      if (error instanceof multer.MulterError) {
        return res.status(400).json({
          success: false,
          request_id: req.requestId,
          error: error.code === "LIMIT_FILE_SIZE"
            ? "File exceeds 10 MB"
            : "Invalid upload request"
        });
      }

      next(error);
    });
  },
  async (req, res) => {
    try {
      const result = await uploadDocument({
        file: req.file,
        authContext: req.authContext,
        requestId: req.requestId
      });

      return res.status(201).json({
        success: true,
        request_id: req.requestId,
        document: result
      });

    } catch (error) {
      console.error("Document upload failed", {
        request_id: req.requestId,
        error_type: error.name
      });

      return res.status(error.statusCode || 500).json({
        success: false,
        request_id: req.requestId,
        error: error.statusCode
          ? error.message
          : "Document upload failed"
      });
    }
  }
);

// GET /api/documents
router.get(
  "/",
  authorize("documents:read"),
  async (req, res) => {
    try {
      const documents = await listDocuments(
        req.authContext.tenantId
      );

      return res.json({
        success: true,
        request_id: req.requestId,
        documents
      });

    } catch {
      return res.status(500).json({
        success: false,
        request_id: req.requestId,
        error: "Unable to retrieve documents"
      });
    }
  }
);

// GET /api/documents/:documentId
router.get(
  "/:documentId",
  authorize("documents:read"),
  async (req, res) => {
    try {
      const document = await getDocument(
        req.authContext.tenantId,
        req.params.documentId
      );

      if (!document) {
        return res.status(404).json({
          success: false,
          request_id: req.requestId,
          error: "Document not found"
        });
      }

      const { s3Key, s3Bucket, s3VersionId, ...safeDocument } =
        document;

      return res.json({
        success: true,
        request_id: req.requestId,
        document: safeDocument
      });

    } catch {
      return res.status(500).json({
        success: false,
        request_id: req.requestId,
        error: "Unable to retrieve document"
      });
    }
  }
);

module.exports = router;
