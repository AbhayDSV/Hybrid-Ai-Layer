
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createOutboxLeaseRepository
} = require("../src/repositories/outbox-lease.repository");

const NOW = new Date("2026-10-29T10:00:00.000Z");

function matchesCondition(value, condition) {
  if (
    condition &&
    typeof condition === "object" &&
    !(condition instanceof Date)
  ) {
    for (const [operator, expected] of Object.entries(condition)) {
      if (operator === "$gte" && !(value >= expected)) {
        return false;
      }

      if (operator === "$lt" && !(value < expected)) {
        return false;
      }

      if (operator === "$lte" && !(value <= expected)) {
        return false;
      }

      if (!["$gte", "$lt", "$lte"].includes(operator)) {
        throw new Error(`UNSUPPORTED_OPERATOR: ${operator}`);
      }
    }

    return true;
  }

  // MongoDB equality to null also matches missing fields.
  if (condition === null) {
    return value === null || value === undefined;
  }

  return value === condition;
}

function matchesQuery(document, query) {
  for (const [key, condition] of Object.entries(query)) {
    if (key === "$and") {
      if (!condition.every(q => matchesQuery(document, q))) {
        return false;
      }
      continue;
    }

    if (key === "$or") {
      if (!condition.some(q => matchesQuery(document, q))) {
        return false;
      }
      continue;
    }

    if (!matchesCondition(document[key], condition)) {
      return false;
    }
  }

  return true;
}

function createOutbox(overrides = {}) {
  return {
    _id: "mongo-id-001",
    outboxId: "outbox-001",
    tenantId: "tenant-a",
    documentId: "doc-001",
    documentChecksum: "a".repeat(64),
    requestId: "original-request",
    eventType: "DOCUMENT_PROCESSING_REQUESTED",
    status: "pending",
    recoveryAuditStatus: "completed",
    attempts: 0,
    nextAttemptAt: NOW,
    leaseUntil: null,
    leaseToken: null,
    createdAt: NOW,
    ...overrides
  };
}

function createFixture(records = [createOutbox()]) {
  const documents = records.map(record => ({ ...record }));
  const calls = [];

  const collection = {
    async findOneAndUpdate(query, update, options) {
      calls.push({ query, update, options });

      // All matching and mutation occur synchronously,
      // before this async function yields.
      const matching = documents
        .filter(document => matchesQuery(document, query));

      if (matching.length === 0) {
        return null;
      }

      // Tests use one eligible document per claim.
      const document = matching[0];

      Object.assign(document, update.$set);

      for (const [key, amount] of Object.entries(update.$inc)) {
        document[key] += amount;
      }

      return { ...document };
    }
  };

  const db = {
    collection(name) {
      assert.equal(name, "document_processing_outbox");
      return collection;
    }
  };

  return {
    repo: createOutboxLeaseRepository(db),
    documents,
    calls
  };
}

function claim(repo, overrides = {}) {
  return repo.claimOne({
    tenantId: "tenant-a",
    now: NOW,
    leaseSeconds: 120,
    maxAttempts: 5,
    ...overrides
  });
}

test("C74: eligible outbox receives an atomic lease", async () => {
  const f = createFixture();

  const result = await claim(f.repo);

  assert.ok(result);
  assert.equal(result.outboxId, "outbox-001");
  assert.equal(result.tenantId, "tenant-a");
  assert.equal(
  result.recoveryAuditStatus,
  "completed"
);
  assert.equal(result.attempts, 1);

  assert.equal(typeof result.leaseToken, "string");
  assert.ok(result.leaseToken.length > 0);

  assert.equal(
    result.leaseUntil.toISOString(),
    "2026-10-29T10:02:00.000Z"
  );

  assert.equal(f.documents[0].attempts, 1);
  assert.equal(
    f.documents[0].leaseToken,
    result.leaseToken
  );

  assert.equal(f.calls.length, 1);
  assert.equal(
    f.calls[0].options.returnDocument,
    "after"
  );
});

test("C75: concurrent publishers cannot claim the same active lease", async () => {
  const f = createFixture();

  const [publisherA, publisherB] = await Promise.all([
    claim(f.repo),
    claim(f.repo)
  ]);

  const successfulClaims = [
    publisherA,
    publisherB
  ].filter(Boolean);

  assert.equal(successfulClaims.length, 1);
  assert.equal(f.documents[0].attempts, 1);

  assert.equal(
    f.documents[0].leaseToken,
    successfulClaims[0].leaseToken
  );
});

test("C76: foreign tenant record cannot be claimed", async () => {
  const f = createFixture([
    createOutbox({
      tenantId: "tenant-b",
      outboxId: "foreign-outbox"
    })
  ]);

  const result = await claim(f.repo);

  assert.equal(result, null);
  assert.equal(f.documents[0].attempts, 0);
  assert.equal(f.documents[0].leaseToken, null);

  assert.equal(
    f.calls[0].query.tenantId,
    "tenant-a"
  );
});

test("C77: unexpired lease cannot be claimed", async () => {
  const future = new Date(
    NOW.getTime() + 60_000
  );

  const f = createFixture([
    createOutbox({
      leaseToken: "existing-publisher-token",
      leaseUntil: future,
      attempts: 1
    })
  ]);

  const result = await claim(f.repo);

  assert.equal(result, null);
  assert.equal(f.documents[0].attempts, 1);
  assert.equal(
    f.documents[0].leaseToken,
    "existing-publisher-token"
  );
});

test("C78: expired lease can be reclaimed", async () => {
  const expired = new Date(
    NOW.getTime() - 1_000
  );

  const f = createFixture([
    createOutbox({
      leaseToken: "expired-token",
      leaseUntil: expired,
      attempts: 1
    })
  ]);

  const result = await claim(f.repo);

  assert.ok(result);
  assert.equal(result.attempts, 2);

  assert.notEqual(
    result.leaseToken,
    "expired-token"
  );

  assert.equal(
    result.leaseUntil.toISOString(),
    "2026-10-29T10:02:00.000Z"
  );
});

test("C79: maximum attempts prevents claiming", async () => {
  const f = createFixture([
    createOutbox({
      attempts: 5
    })
  ]);

  const result = await claim(f.repo, {
    maxAttempts: 5
  });

  assert.equal(result, null);
  assert.equal(f.documents[0].attempts, 5);
  assert.equal(f.documents[0].leaseToken, null);
});

test("C80: incomplete audit and future retry are ineligible", async () => {
  const future = new Date(
    NOW.getTime() + 300_000
  );

  const f = createFixture([
    createOutbox({
      outboxId: "audit-incomplete",
      recoveryAuditStatus: "pending"
    }),
    createOutbox({
      _id: "mongo-id-002",
      outboxId: "retry-not-due",
      nextAttemptAt: future
    })
  ]);

  const result = await claim(f.repo);

  assert.equal(result, null);

  assert.equal(f.documents[0].attempts, 0);
  assert.equal(f.documents[1].attempts, 0);
});

