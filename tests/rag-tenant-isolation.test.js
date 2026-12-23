
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");

const embeddingPath = require.resolve(
  path.join(root, "src/providers/embedding.provider.js")
);

const vectorPath = require.resolve(
  path.join(root, "src/repositories/vector.repository.js")
);

const documentPath = require.resolve(
  path.join(root, "src/repositories/document.repository.js")
);

const auditPath = require.resolve(
  path.join(root, "src/repositories/audit.repository.js")
);

const retrievalPath = require.resolve(
  path.join(root, "src/services/rag-retrieval.service.js")
);

const TENANT_A = "tenant-company-a";
const TENANT_B = "tenant-company-b";

const DOCUMENT_A = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_B = "22222222-2222-4222-8222-222222222222";

const MODEL = "nomic-embed-text";

let vectorRecords = [];
let documents = new Map();
let auditEvents = [];
let vectorCalls = [];
let documentCalls = [];

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

function makeChunk(tenantId, documentId, text) {
  return {
    tenantId,
    documentId,
    chunkIndex: 0,
    pageNumber: 2,
    text,
    score: 0.91,
    embeddingModel: MODEL
  };
}

function makeDocument(tenantId, documentId, name) {
  return {
    tenantId,
    documentId,
    originalName: name,
    fileName: name,
    filename: name,
    status: "processed",
    embeddingModel: MODEL
  };
}

function resetData() {
  vectorRecords = [];
  documents = new Map();
  auditEvents = [];
  vectorCalls = [];
  documentCalls = [];
}

// Mock query embeddings.
mockModule(embeddingPath, {
  embedTexts: async texts => ({
    vectors: texts.map(() => [0.1, 0.2, 0.3]),
    dimensions: 3,
    model: MODEL
  })
});

// Mock the repository's tenant-scoped vector search.
// This simulates the intended MongoDB filtering behavior.
mockModule(vectorPath, {
  searchVectors: async args => {
    vectorCalls.push(args);

    return vectorRecords
      .filter(chunk =>
        chunk.tenantId === args.tenantId &&
        chunk.embeddingModel === args.embeddingModel &&
        (
          !args.documentId ||
          chunk.documentId === args.documentId
        )
      )
      .slice(0, args.limit || 5);
  }
});

// Mock document metadata lookup.
mockModule(documentPath, {
  getDocument: async (tenantId, documentId) => {
    documentCalls.push({ tenantId, documentId });

    const document = documents.get(documentId);

    if (!document || document.tenantId !== tenantId) {
      return null;
    }

    return document;
  }
});

// Mock durable audit storage.
mockModule(auditPath, {
  saveAuditEvent: async event => {
    auditEvents.push(structuredClone(event));
  }
});

// Load the REAL retrieval service after mocks.
delete require.cache[retrievalPath];

const { retrieveContext } = require(retrievalPath);

async function searchAsTenant({
  tenantId = TENANT_A,
  documentId = null
} = {}) {
  const requestId = crypto.randomUUID();

  const response = await retrieveContext({
    query: "What is the annual leave entitlement?",
    tenantId,
    requestId,
    documentId,
    limit: 5
  });

  return { response, requestId };
}

function assertNoForeignData(response) {
  const serialized = JSON.stringify(response);

  assert.ok(!serialized.includes("SECRET_TENANT_B"));
  assert.ok(!serialized.includes(DOCUMENT_B));
  assert.ok(!serialized.includes("company-b-policy.pdf"));
}

function assertAuditTenant(requestId) {
  assert.ok(auditEvents.length > 0);

  for (const event of auditEvents) {
    assert.equal(event.tenantId, TENANT_A);
    assert.equal(event.requestId, requestId);
  }
}

test.beforeEach(() => {
  resetData();
});

// C23: Tenant A accesses its own processed document.
test("C23: own-tenant retrieval succeeds", async () => {
  vectorRecords = [
    makeChunk(
      TENANT_A,
      DOCUMENT_A,
      "Employees receive 24 days of annual leave."
    )
  ];

  documents.set(
    DOCUMENT_A,
    makeDocument(
      TENANT_A,
      DOCUMENT_A,
      "company-a-policy.pdf"
    )
  );

  const { response, requestId } = await searchAsTenant({
    documentId: DOCUMENT_A
  });

  assert.equal(response.results.length, 1);

  assert.equal(
    response.results[0].document_id,
    DOCUMENT_A
  );

  assert.equal(
    response.results[0].citation.document_id,
    DOCUMENT_A
  );

  assert.ok(
    response.results[0].text.includes("24 days")
  );

  assert.equal(vectorCalls[0].tenantId, TENANT_A);
  assert.equal(vectorCalls[0].documentId, DOCUMENT_A);

  assertAuditTenant(requestId);
});

// C24: Tenant A knows Tenant B's UUID.
// MongoDB filtering must prevent cross-tenant results.
// test("C24: foreign document UUID returns no evidence", async () => {
//   vectorRecords = [
//     makeChunk(
//       TENANT_B,
//       DOCUMENT_B,
//       "SECRET_TENANT_B: confidential HR policy."
//     )
//   ];

//   documents.set(
//     DOCUMENT_B,
//     makeDocument(
//       TENANT_B,
//       DOCUMENT_B,
//       "company-b-policy.pdf"
//     )
//   );

//  await assert.rejects(
//   () => searchAsTenant({
//     documentId: DOCUMENT_B
//   }),
//   error => {
//     assert.equal(error.message, "DOCUMENT_NOT_AVAILABLE");
//     return true;
//   }
// );

//   assert.equal(vectorCalls[0].tenantId, TENANT_A);
//   assert.equal(vectorCalls[0].documentId, DOCUMENT_B);

//   assertAuditTenant(requestId);
// });

test("C24: foreign document UUID is rejected", async () => {
  vectorRecords = [
    makeChunk(
      TENANT_B,
      DOCUMENT_B,
      "SECRET_TENANT_B: confidential HR policy."
    )
  ];

  documents.set(
    DOCUMENT_B,
    makeDocument(
      TENANT_B,
      DOCUMENT_B,
      "company-b-policy.pdf"
    )
  );

  await assert.rejects(
    () => searchAsTenant({
      documentId: DOCUMENT_B
    }),
    {
      message: "DOCUMENT_NOT_AVAILABLE"
    }
  );

  // All metadata lookups must use Tenant A.
  assert.ok(
    documentCalls.every(
      call => call.tenantId === TENANT_A
    )
  );

  // No vector search may use Tenant B's identity.
  assert.ok(
    vectorCalls.every(
      call => call.tenantId === TENANT_A
    )
  );

  // No foreign document details may appear in audit data.
  const serializedAudit = JSON.stringify(auditEvents);

  assert.ok(!serializedAudit.includes("SECRET_TENANT_B"));
  assert.ok(!serializedAudit.includes("company-b-policy.pdf"));
});

// C25: A poisoned vector candidate must not leak.
// Deliberately bypass the normal mock filter for one call.
test("C25: foreign-tenant vector candidate rejected", async () => {
  const foreign = makeChunk(
    TENANT_B,
    DOCUMENT_B,
    "SECRET_TENANT_B: restricted salary records."
  );

  documents.set(
    DOCUMENT_B,
    makeDocument(
      TENANT_B,
      DOCUMENT_B,
      "company-b-policy.pdf"
    )
  );

  const cached = require.cache[vectorPath];
  const originalSearch = cached.exports.searchVectors;

  // The retrieval service captures imports when loaded,
  // so reload it with a poisoned repository response.
  cached.exports.searchVectors = async () => [foreign];

  delete require.cache[retrievalPath];
  const poisonedRetrieval =
    require(retrievalPath).retrieveContext;

  try {
    const requestId = crypto.randomUUID();

    const response = await poisonedRetrieval({
      query: "Show salary records",
      tenantId: TENANT_A,
      requestId,
      limit: 5
    });

    assert.equal(response.results.length, 0);
    assertNoForeignData(response);

    // Metadata lookup must still use the request tenant.
    assert.ok(documentCalls.every(
      call => call.tenantId === TENANT_A
    ));

    assertAuditTenant(requestId);
  } finally {
    cached.exports.searchVectors = originalSearch;
    delete require.cache[retrievalPath];
  }
});

// C26: If metadata lookup unexpectedly returns a
// document owned by another tenant, no citation
// should be exposed.
test("C26: foreign metadata must not authorize citations", async () => {
  const chunk = makeChunk(
    TENANT_A,
    DOCUMENT_B,
    "SECRET_TENANT_B: restricted bonus policy."
  );

  const cachedVector = require.cache[vectorPath];
  const cachedDocument = require.cache[documentPath];

  const oldSearch = cachedVector.exports.searchVectors;
  const oldGetDocument = cachedDocument.exports.getDocument;

  cachedVector.exports.searchVectors =
    async () => [chunk];

  cachedDocument.exports.getDocument =
    async () => makeDocument(
      TENANT_B,
      DOCUMENT_B,
      "company-b-policy.pdf"
    );

  delete require.cache[retrievalPath];

  try {
    const retriever =
      require(retrievalPath).retrieveContext;

    const response = await retriever({
      query: "Show the restricted bonus policy",
      tenantId: TENANT_A,
      requestId: crypto.randomUUID(),
      limit: 5
    });

    assert.equal(response.results.length, 0);
    assertNoForeignData(response);
  } finally {
    cachedVector.exports.searchVectors = oldSearch;
    cachedDocument.exports.getDocument = oldGetDocument;
    delete require.cache[retrievalPath];
  }
});

// C27: Empty retrieval must produce empty evidence.
test("C27: no relevant documents returns no evidence", async () => {
  const { response, requestId } = await searchAsTenant();

  assert.equal(response.results.length, 0);
  assert.equal(response.results_count, 0);

  assertAuditTenant(requestId);
});

