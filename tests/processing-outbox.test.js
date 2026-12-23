
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createProcessingOutboxRepository
} = require("../src/repositories/processing-outbox.repository");

test("C43: invalid database is rejected", () => {
  assert.throws(
    () => createProcessingOutboxRepository(null),
    { message: "MONGODB_DATABASE_REQUIRED" }
  );
});

test("C44: valid request creates pending outbox", async () => {
  let stored = null;
  const indexes = [];

  const collection = {
    createIndex: async (keys, options) => {
      indexes.push({ keys, options });
    },

    updateOne: async (filter, update) => {
      if (stored) {
        return { upsertedCount: 0 };
      }

      stored = structuredClone(
        update.$setOnInsert
      );

      return { upsertedCount: 1 };
    },

    findOne: async () => stored
  };

  const db = {
    collection: name => {
      assert.equal(
        name,
        "document_processing_outbox"
      );

      return collection;
    }
  };

  const repository = createProcessingOutboxRepository(db);

  await repository.initializeIndexes();

  assert.equal(indexes.length, 3);
  assert.equal(indexes[0].options.unique, true);

  const args = {
    tenantId: "tenant-demo-001",
    documentId: "test-document-001",
    documentChecksum: "a".repeat(64),
    requestId: "test-request-001"
  };

  const first =
    await repository.createPendingProcessingRequest(args);

  const second =
    await repository.createPendingProcessingRequest(args);

  assert.equal(first.created, true);
  assert.equal(first.status, "pending");

  assert.equal(second.created, false);
  assert.equal(second.outboxId, first.outboxId);
});

test("C45: invalid checksum is rejected", async () => {
  const repository = createProcessingOutboxRepository({
    collection: () => ({})
  });

  await assert.rejects(
    repository.createPendingProcessingRequest({
      tenantId: "tenant-demo-001",
      documentId: "test-document-001",
      documentChecksum: "invalid",
      requestId: "test-request-001"
    }),
    { message: "INVALID_DOCUMENT_CHECKSUM" }
  );
});


test("C54: recovery audit completion is tenant-scoped and idempotent", async () => {
  const records = [{
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    recoveryAuditStatus: "pending",
    recoveryAuditCompletedAt: null
  }];

  const collection = {
    async updateOne(filter, update) {
      const record = records.find(item =>
        item.tenantId === filter.tenantId &&
        item.outboxId === filter.outboxId &&
        item.recoveryAuditStatus ===
          filter.recoveryAuditStatus
      );

      if (!record) {
        return { modifiedCount: 0 };
      }

      Object.assign(record, update.$set);
      return { modifiedCount: 1 };
    }
  };

  const repository = createProcessingOutboxRepository({
    collection: () => collection
  });

  const first = await repository.markRecoveryAuditCompleted({
    tenantId: "tenant-a",
    outboxId: "outbox-001"
  });

  const second = await repository.markRecoveryAuditCompleted({
    tenantId: "tenant-a",
    outboxId: "outbox-001"
  });

  const foreignTenant = await repository.markRecoveryAuditCompleted({
    tenantId: "tenant-b",
    outboxId: "outbox-001"
  });

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(foreignTenant, false);

  assert.equal(
    records[0].recoveryAuditStatus,
    "completed"
  );

  assert.ok(
    records[0].recoveryAuditCompletedAt instanceof Date
  );
});



test("C61: existing outbox preserves original request and audit state", async () => {
  const stored = {
    outboxId: "outbox-001",
    tenantId: "tenant-a",
    documentId: "doc-001",
    documentChecksum: "a".repeat(64),
    requestId: "original-upload-request",
    status: "pending",
    recoveryAuditStatus: "pending",
    recoveryAuditCompletedAt: null
  };

  const collection = {
    async updateOne() {
      return { upsertedCount: 0 };
    },

    async findOne() {
      return stored;
    }
  };

  const repository = createProcessingOutboxRepository({
    collection: () => collection
  });

  const result =
    await repository.createPendingProcessingRequest({
      tenantId: "tenant-a",
      documentId: "doc-001",
      documentChecksum: "a".repeat(64),
      requestId: "new-reconciliation-request"
    });

  assert.equal(result.created, false);

  assert.equal(
    result.requestId,
    "original-upload-request"
  );

  assert.equal(
    result.recoveryAuditStatus,
    "pending"
  );

  assert.equal(
    result.recoveryAuditCompletedAt,
    null
  );
});


test("C66: legacy outbox audit state is initialized safely", async () => {
  const record = {
    tenantId: "tenant-a",
    outboxId: "outbox-001",
    documentId: "doc-001",
    requestId: "original-request",
    status: "pending",
    attempts: 2
  };

  const collection = {
    async updateOne(filter, update) {
      if (
        filter.tenantId === record.tenantId &&
        filter.outboxId === record.outboxId &&
        filter.recoveryAuditStatus?.$exists === false &&
        !Object.hasOwn(record, "recoveryAuditStatus")
      ) {
        Object.assign(record, update.$set);
        return { modifiedCount: 1 };
      }

      return { modifiedCount: 0 };
    },

    async findOne(filter) {
      if (
        filter.tenantId === record.tenantId &&
        filter.outboxId === record.outboxId
      ) {
        return { ...record };
      }

      return null;
    }
  };

  const repository = createProcessingOutboxRepository({
    collection: () => collection
  });

  const result = await repository.getRecoveryAuditState({
    tenantId: "tenant-a",
    outboxId: "outbox-001"
  });

  assert.equal(result.recoveryAuditStatus, "pending");
  assert.equal(result.requestId, "original-request");

  // SQS-related fields remain unchanged.
  assert.equal(record.status, "pending");
  assert.equal(record.attempts, 2);

  // Repeated initialization must not reset state.
  const second = await repository.getRecoveryAuditState({
    tenantId: "tenant-a",
    outboxId: "outbox-001"
  });

  assert.equal(second.recoveryAuditStatus, "pending");
});

test("C67: audit state lookup enforces tenant isolation", async () => {
  const collection = {
    async updateOne() {
      return { modifiedCount: 0 };
    },

    async findOne() {
      return null;
    }
  };

  const repository = createProcessingOutboxRepository({
    collection: () => collection
  });

  await assert.rejects(
    repository.getRecoveryAuditState({
      tenantId: "foreign-tenant",
      outboxId: "outbox-001"
    }),
    { message: "OUTBOX_RECORD_NOT_FOUND" }
  );
});
