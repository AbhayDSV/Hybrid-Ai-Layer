
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  reconcileDocumentOutbox
} = require("../src/services/document-reconciliation.service");

function createFixture({
  documentTenant = "tenant-a",
  initialOutbox = null,
  auditFailsOnce = false
} = {}) {
  const previousBucket = process.env.S3_BUCKET;
  process.env.S3_BUCKET = "test-private-bucket";

  const checksum = "a".repeat(64);

  const document = {
    tenantId: documentTenant,
    documentId: "doc-001",
    status: "uploaded",
    embeddingStatus: "pending",
    checksumSha256: checksum,
    s3Bucket: "test-private-bucket",
    s3Key:
      `tenants/${documentTenant}/documents/doc-001/original.pdf`
  };

  let storedOutbox = initialOutbox;
  let inserts = 0;
  let failAudit = auditFailsOnce;
  const audits = [];

  const dependencies = {
    scanner: {
      async findRecoveryCandidates() {
        return {
          candidates: [{
            tenantId: "tenant-a",
            documentId: "doc-001",
            documentChecksum: checksum
          }],
          nextCursor: null
        };
      }
    },

    async getDocument() {
      return document;
    },

    outbox: {
      async createPendingProcessingRequest(args) {
        if (storedOutbox) {
          return { ...storedOutbox, created: false };
        }

        inserts++;

        storedOutbox = {
          outboxId: "outbox-001",
          status: "pending",
          ...args
        };

        return { ...storedOutbox, created: true };
      }
    },

    async saveAuditEvent(event) {
      if (failAudit) {
        failAudit = false;
        throw new Error("SIMULATED_AUDIT_FAILURE");
      }

      audits.push(event);
    }
  };

  return {
    dependencies,
    audits,
    getInsertCount: () => inserts,
    restore() {
      if (previousBucket === undefined) {
        delete process.env.S3_BUCKET;
      } else {
        process.env.S3_BUCKET = previousBucket;
      }
    }
  };
}

test("C48: recovery creates only one outbox", async () => {
  const fixture = createFixture();

  try {
    const options = {
      tenantId: "tenant-a",
      requestId: "recovery-test",
      dependencies: fixture.dependencies
    };

    const first = await reconcileDocumentOutbox(options);
    const second = await reconcileDocumentOutbox(options);

    assert.equal(first.recovered, 1);
    assert.equal(first.failed, 0);

    assert.equal(second.recovered, 0);
    assert.equal(second.existing, 1);

    assert.equal(fixture.getInsertCount(), 1);
    assert.equal(fixture.audits.length, 1);
  } finally {
    fixture.restore();
  }
});

test("C49: foreign tenant document is rejected", async () => {
  const fixture = createFixture({
    documentTenant: "tenant-b"
  });

  try {
    const result = await reconcileDocumentOutbox({
      tenantId: "tenant-a",
      requestId: "recovery-test",
      dependencies: fixture.dependencies
    });

    assert.equal(result.recovered, 0);
    assert.equal(result.skipped, 1);
    assert.equal(fixture.getInsertCount(), 0);
  } finally {
    fixture.restore();
  }
});

test("C50: audit failure preserves outbox for retry", async () => {
  const fixture = createFixture({
    auditFailsOnce: true
  });

  try {
    const options = {
      tenantId: "tenant-a",
      requestId: "recovery-test",
      dependencies: fixture.dependencies
    };

    const first = await reconcileDocumentOutbox(options);

    assert.equal(first.failed, 1);
    assert.equal(fixture.getInsertCount(), 1);

    const second = await reconcileDocumentOutbox(options);

    assert.equal(second.existing, 1);
    assert.equal(second.failed, 0);
    assert.equal(fixture.getInsertCount(), 1);
  } finally {
    fixture.restore();
  }
});

