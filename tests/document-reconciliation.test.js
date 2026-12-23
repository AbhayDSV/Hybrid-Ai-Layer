
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  reconcileDocumentOutbox
} = require("../src/services/document-reconciliation.service");

const TEST_BUCKET = "test-private-bucket";
const CHECKSUM = "a".repeat(64);

function createFixture({
  documentTenant = "tenant-a",
  initialOutbox = null,
  failAuditOnce = false,
  failOutboxOnce = false
} = {}) {
  const originalBucket = process.env.S3_BUCKET;
  process.env.S3_BUCKET = TEST_BUCKET;

  const document = {
    tenantId: documentTenant,
    documentId: "doc-001",
    status: "uploaded",
    embeddingStatus: "pending",
    checksumSha256: CHECKSUM,
    s3Bucket: TEST_BUCKET,
    s3Key:
      `tenants/${documentTenant}/documents/doc-001/original.pdf`
  };

  let storedOutbox = initialOutbox
    ? {
        tenantId: "tenant-a",
        documentId: "doc-001",
        outboxId: "outbox-001",
        requestId: "original-upload-request",
        status: "pending",
        recoveryAuditStatus: "pending",
        ...initialOutbox
      }
    : null;

  let inserts = 0;
  let auditCompletions = 0;

  let shouldFailAudit = failAuditOnce;
  let shouldFailOutbox = failOutboxOnce;

  const failureAudits = [];

  const dependencies = {
    scanner: {
      async findRecoveryCandidates({ tenantId }) {
        assert.equal(tenantId, "tenant-a");

        return {
          candidates: [{
            tenantId: "tenant-a",
            documentId: "doc-001",
            documentChecksum: CHECKSUM
          }],
          nextCursor: null
        };
      }
    },

    async getDocument(tenantId, documentId) {
      assert.equal(tenantId, "tenant-a");
      assert.equal(documentId, "doc-001");

      return document;
    },

    outbox: {
      async createPendingProcessingRequest(args) {
        assert.equal(args.tenantId, "tenant-a");
        assert.equal(args.documentId, "doc-001");
        assert.equal(args.documentChecksum, CHECKSUM);

        if (shouldFailOutbox) {
          shouldFailOutbox = false;
          throw new Error("SIMULATED_OUTBOX_FAILURE");
        }

        if (storedOutbox) {
          return {
            ...storedOutbox,
            created: false
          };
        }

        inserts++;

        storedOutbox = {
          outboxId: "outbox-001",
          tenantId: args.tenantId,
          documentId: args.documentId,
          documentChecksum: args.documentChecksum,
          requestId: args.requestId,
          status: "pending",
          recoveryAuditStatus: "pending"
        };

        return {
          ...storedOutbox,
          created: true
        };
      }
    },

    async completeAudit({ tenantId, outbox }) {
      assert.equal(tenantId, "tenant-a");
      assert.equal(outbox.tenantId, tenantId);
      assert.equal(outbox.documentId, "doc-001");

      if (shouldFailAudit) {
        shouldFailAudit = false;
        throw new Error("SIMULATED_AUDIT_COMPLETION_FAILURE");
      }

      if (storedOutbox.recoveryAuditStatus === "completed") {
        return {
          status: "already_completed",
          auditCreated: false
        };
      }

      // Emulate the persistent completion state.
      storedOutbox.recoveryAuditStatus = "completed";
      auditCompletions++;

      return {
        status: "completed",
        auditCreated: true,
        eventId:
          `document-outbox-registration:${outbox.outboxId}`
      };
    },

    async saveAuditEvent(event) {
      assert.equal(event.tenantId, "tenant-a");
      failureAudits.push(event);
    }
  };

  return {
    dependencies,
    failureAudits,

    getInsertCount() {
      return inserts;
    },

    getAuditCompletionCount() {
      return auditCompletions;
    },

    getOutbox() {
      return storedOutbox;
    },

    restore() {
      if (originalBucket === undefined) {
        delete process.env.S3_BUCKET;
      } else {
        process.env.S3_BUCKET = originalBucket;
      }
    }
  };
}

function reconcile(dependencies, requestId = "recovery-run-001") {
  return reconcileDocumentOutbox({
    tenantId: "tenant-a",
    requestId,
    dependencies
  });
}

test("C48: repeated reconciliation is idempotent", async () => {
  const f = createFixture();

  try {
    const first = await reconcile(f.dependencies);
    const second = await reconcile(
      f.dependencies,
      "recovery-run-002"
    );

    assert.equal(first.recovered, 1);
    assert.equal(first.failed, 0);

    assert.equal(second.recovered, 0);
    assert.equal(second.existing, 1);
    assert.equal(second.failed, 0);

    assert.equal(f.getInsertCount(), 1);
    assert.equal(f.getAuditCompletionCount(), 1);
    assert.equal(f.failureAudits.length, 0);
  } finally {
    f.restore();
  }
});

test("C49: foreign tenant document is skipped", async () => {
  const f = createFixture({
    documentTenant: "tenant-b"
  });

  try {
    const result = await reconcile(f.dependencies);

    assert.equal(result.recovered, 0);
    assert.equal(result.existing, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 0);

    assert.equal(f.getInsertCount(), 0);
    assert.equal(f.getAuditCompletionCount(), 0);
  } finally {
    f.restore();
  }
});

test("C50: failed audit completion preserves outbox", async () => {
  const f = createFixture({
    failAuditOnce: true
  });

  try {
    const first = await reconcile(f.dependencies);

    assert.equal(first.failed, 1);
    assert.equal(first.recovered, 0);

    // Outbox insertion already succeeded.
    assert.equal(f.getInsertCount(), 1);

    assert.equal(
      f.getOutbox().recoveryAuditStatus,
      "pending"
    );

    // Existing failure auditing must remain functional.
    assert.equal(f.failureAudits.length, 1);
    assert.equal(
      f.failureAudits[0].event,
      "DOCUMENT_OUTBOX_RECONCILIATION_FAILED"
    );

    const second = await reconcile(
      f.dependencies,
      "recovery-run-002"
    );

    assert.equal(second.failed, 0);
    assert.equal(second.existing, 1);

    // No second outbox record.
    assert.equal(f.getInsertCount(), 1);

    assert.equal(
      f.getOutbox().recoveryAuditStatus,
      "completed"
    );

    assert.equal(f.getAuditCompletionCount(), 1);
  } finally {
    f.restore();
  }
});

test("C71: existing pending outbox audit is recovered", async () => {
  const f = createFixture({
    initialOutbox: {
      recoveryAuditStatus: "pending"
    }
  });

  try {
    const result = await reconcile(f.dependencies);

    assert.equal(result.recovered, 0);
    assert.equal(result.existing, 1);
    assert.equal(result.failed, 0);

    assert.equal(f.getInsertCount(), 0);
    assert.equal(f.getAuditCompletionCount(), 1);

    assert.equal(
      f.getOutbox().recoveryAuditStatus,
      "completed"
    );

    assert.equal(f.failureAudits.length, 0);
  } finally {
    f.restore();
  }
});

test("C72: outbox failure creates tenant-scoped failure audit", async () => {
  const f = createFixture({
    failOutboxOnce: true
  });

  try {
    const result = await reconcile(f.dependencies);

    assert.equal(result.failed, 1);
    assert.equal(result.recovered, 0);

    assert.equal(f.getInsertCount(), 0);
    assert.equal(f.getAuditCompletionCount(), 0);

    assert.equal(f.failureAudits.length, 1);

    const event = f.failureAudits[0];

    assert.equal(event.tenantId, "tenant-a");
    assert.equal(event.requestId, "recovery-run-001");
    assert.equal(
      event.event,
      "DOCUMENT_OUTBOX_RECONCILIATION_FAILED"
    );
    assert.equal(event.status, "failed");
    assert.equal(event.details.documentId, "doc-001");
  } finally {
    f.restore();
  }
});

test("C73: successful recovery writes no failure audit", async () => {
  const f = createFixture();

  try {
    const result = await reconcile(f.dependencies);

    assert.equal(result.failed, 0);
    assert.equal(result.recovered, 1);
    assert.equal(result.scanned, 1);

    assert.equal(f.failureAudits.length, 0);
    assert.equal(f.getAuditCompletionCount(), 1);
  } finally {
    f.restore();
  }
});
