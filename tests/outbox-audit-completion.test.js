
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createOutboxAuditCompletionService
} = require("../src/services/outbox-audit-completion.service");

function fixture(options = {}) {
  const audits = [];

  const record = {
    tenantId: "tenant-a",
    documentId: "doc-001",
    outboxId: "outbox-001",
    requestId: "original-upload-request",
    recoveryAuditStatus: options.legacy
      ? undefined
      : "pending"
  };

  let failMarkOnce = false;
  let simulateConcurrentCompletion = false;
  let reads = 0;

  const collection = {
    async updateOne(filter, update) {
      const existing = audits.find(item =>
        item.tenantId === filter.tenantId &&
        item.eventId === filter.eventId
      );

      if (existing) {
        return { upsertedCount: 0 };
      }

      audits.push({ ...update.$setOnInsert });

      return { upsertedCount: 1 };
    },

    async findOne(filter) {
      return audits.find(item =>
        item.tenantId === filter.tenantId &&
        item.eventId === filter.eventId
      ) || null;
    }
  };

  const db = {
    collection: () => collection
  };

  const outboxRepository = {
    async getRecoveryAuditState({ tenantId, outboxId }) {
      assert.equal(tenantId, "tenant-a");
      assert.equal(outboxId, "outbox-001");

      reads++;

      if (record.recoveryAuditStatus === undefined) {
        record.recoveryAuditStatus = "pending";
      }

      return { ...record };
    },

    async markRecoveryAuditCompleted({ tenantId, outboxId }) {
      assert.equal(tenantId, "tenant-a");
      assert.equal(outboxId, "outbox-001");

      if (failMarkOnce) {
        failMarkOnce = false;
        throw new Error("SIMULATED_MARK_FAILURE");
      }

      if (simulateConcurrentCompletion) {
        simulateConcurrentCompletion = false;
        record.recoveryAuditStatus = "completed";
        return false;
      }

      if (record.recoveryAuditStatus === "completed") {
        return false;
      }

      record.recoveryAuditStatus = "completed";
      return true;
    }
  };

  return {
    service: createOutboxAuditCompletionService(db),
    outbox: { ...record },
    outboxRepository,
    audits,
    getReads: () => reads,
    failNextMark() {
      failMarkOnce = true;
    },
    simulateConcurrentCompletion() {
      simulateConcurrentCompletion = true;
    }
  };
}

test("C62: audit insertion and completion succeed", async () => {
  const f = fixture();

  const result = await f.service.completeAudit({
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  });

  assert.equal(result.status, "completed");
  assert.equal(result.auditCreated, true);
  assert.equal(f.audits.length, 1);
  assert.equal(
    f.audits[0].requestId,
    "original-upload-request"
  );
});

test("C63: failed completion retries without duplicate audit", async () => {
  const f = fixture();
  f.failNextMark();

  const args = {
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  };

  await assert.rejects(
    f.service.completeAudit(args),
    { message: "SIMULATED_MARK_FAILURE" }
  );

  assert.equal(f.audits.length, 1);

  const retried = await f.service.completeAudit(args);

  assert.equal(retried.status, "completed");
  assert.equal(retried.auditCreated, false);
  assert.equal(f.audits.length, 1);
});

test("C64: foreign tenant cannot complete audit", async () => {
  const f = fixture();

  await assert.rejects(
    f.service.completeAudit({
      tenantId: "tenant-b",
      outbox: f.outbox,
      outboxRepository: f.outboxRepository
    }),
    { message: "INVALID_OUTBOX_AUDIT_CONTEXT" }
  );

  assert.equal(f.audits.length, 0);
});

test("C65: completed audit skips duplicate insertion", async () => {
  const f = fixture();

  // Simulate persisted completion before the call.
  await f.outboxRepository.markRecoveryAuditCompleted({
    tenantId: "tenant-a",
    outboxId: "outbox-001"
  });

  const result = await f.service.completeAudit({
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  });

  assert.equal(result.status, "already_completed");
  assert.equal(f.audits.length, 0);
});

test("C68: legacy audit state initializes and completes", async () => {
  const f = fixture({ legacy: true });

  const result = await f.service.completeAudit({
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  });

  assert.equal(result.status, "completed");
  assert.equal(f.audits.length, 1);
});

test("C69: concurrent audit completion is accepted", async () => {
  const f = fixture();

  f.simulateConcurrentCompletion();

  const result = await f.service.completeAudit({
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  });

  assert.equal(result.status, "already_completed");
  assert.equal(f.audits.length, 1);
  assert.equal(f.getReads(), 2);
});

test("C70: stale caller status cannot cause duplicate audit", async () => {
  const f = fixture();

  const args = {
    tenantId: "tenant-a",
    outbox: f.outbox,
    outboxRepository: f.outboxRepository
  };

  const first = await f.service.completeAudit(args);
  const second = await f.service.completeAudit(args);

  assert.equal(first.status, "completed");
  assert.equal(second.status, "already_completed");
  assert.equal(f.audits.length, 1);
});
