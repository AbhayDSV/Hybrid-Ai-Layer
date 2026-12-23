
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createIdempotentAuditRepository
} = require("../src/repositories/idempotent-audit.repository");

function makeFixture() {
  const records = [];
  const indexes = [];

  const collection = {
    async createIndex(keys, options) {
      indexes.push({ keys, options });
    },

    async updateOne(filter, update) {
      const existing = records.find(
        item =>
          item.tenantId === filter.tenantId &&
          item.eventId === filter.eventId
      );

      if (existing) {
        return { upsertedCount: 0 };
      }

      records.push({
        ...update.$setOnInsert
      });

      return { upsertedCount: 1 };
    },

    async findOne(filter) {
      return records.find(
        item =>
          item.tenantId === filter.tenantId &&
          item.eventId === filter.eventId
      ) || null;
    }
  };

  const db = {
    collection(name) {
      assert.equal(name, "ai_audit_logs");
      return collection;
    }
  };

  return {
    repository: createIdempotentAuditRepository(db),
    records,
    indexes
  };
}

function makeEvent(overrides = {}) {
  return {
    tenantId: "tenant-demo-001",
    eventId: "document-outbox-recovered:outbox-001",
    requestId: "recovery-request-001",
    event: "DOCUMENT_OUTBOX_RECOVERED",
    provider: "document-reconciliation",
    status: "success",
    details: {
      documentId: "doc-001",
      outboxId: "outbox-001"
    },
    ...overrides
  };
}

test("C55: creates unique tenant audit index", async () => {
  const fixture = makeFixture();

  await fixture.repository.initializeIndexes();

  assert.equal(fixture.indexes.length, 1);
  assert.equal(fixture.indexes[0].options.unique, true);
});

test("C56: repeated audit creates only one record", async () => {
  const fixture = makeFixture();
  const event = makeEvent();

  const first = await fixture.repository.insertAuditOnce(event);
  const second = await fixture.repository.insertAuditOnce(event);

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(fixture.records.length, 1);
});

test("C57: audit identity is tenant-scoped", async () => {
  const fixture = makeFixture();

  await fixture.repository.insertAuditOnce(makeEvent());

  await fixture.repository.insertAuditOnce(
    makeEvent({ tenantId: "tenant-b" })
  );

  assert.equal(fixture.records.length, 2);
  assert.notEqual(
    fixture.records[0].tenantId,
    fixture.records[1].tenantId
  );
});


test("C58: conflicting event ID is rejected", async () => {
  const fixture = makeFixture();

  await fixture.repository.insertAuditOnce(
    makeEvent()
  );

  await assert.rejects(
    fixture.repository.insertAuditOnce(
      makeEvent({
        details: {
          documentId: "different-document",
          outboxId: "outbox-001"
        }
      })
    ),
    { message: "AUDIT_EVENT_ID_COLLISION" }
  );

  assert.equal(fixture.records.length, 1);
});

test("C59: audit insertion requests majority writes", async () => {
  let receivedOptions = null;

  const db = {
    collection(name) {
      assert.equal(name, "ai_audit_logs");

      return {
        async updateOne(filter, update, options) {
          receivedOptions = options;

          return {
            upsertedCount: 1
          };
        }
      };
    }
  };

  const repository =
    createIdempotentAuditRepository(db);

  const result = await repository.insertAuditOnce(
    makeEvent()
  );

  assert.equal(result.created, true);

  assert.deepEqual(
    receivedOptions.writeConcern,
    { w: "majority" }
  );

  assert.equal(receivedOptions.upsert, true);
});

test("C60: duplicate-key race verifies event contents", async () => {
  const original = makeEvent();

  const db = {
    collection() {
      return {
        async updateOne() {
          const error = new Error(
            "Simulated concurrent duplicate"
          );

          error.code = 11000;
          throw error;
        },

        async findOne() {
          return {
            ...original,
            timestamp: new Date()
          };
        }
      };
    }
  };

  const repository =
    createIdempotentAuditRepository(db);

  const result = await repository.insertAuditOnce(
    original
  );

  assert.equal(result.created, false);
  assert.equal(
    result.eventId,
    original.eventId
  );
});
