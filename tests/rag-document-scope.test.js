
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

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

const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "22222222-2222-4222-8222-222222222222";

const EMBEDDING_MODEL = "nomic-embed-text";

let candidates = [];
let metadata = new Map();
let vectorCalls = [];
let documentCalls = [];
let auditEvents = [];

function mockModule(filename, exports) {
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports
  };
}

function makeDocument({
  tenantId = TENANT_A,
  documentId = DOC_A,
  originalName = "document-a.pdf"
} = {}) {
  return {
    tenantId,
    documentId,
    originalName,
    status: "processed",
    embeddingModel: EMBEDDING_MODEL
  };
}

function makeChunk({
  tenantId = TENANT_A,
  documentId = DOC_A,
  chunkIndex = 0,
  text = "Document A states employees receive 24 days of leave."
} = {}) {
  return {
    tenantId,
    documentId,
    chunkIndex,
    pageNumber: 2,
    text,
    score: 0.95,
    embeddingModel: EMBEDDING_MODEL
  };
}

// Mock the embedding model.
mockModule(embeddingPath, {
  embedTexts: async texts => ({
    vectors: texts.map(() => [0.1, 0.2, 0.3]),
    dimensions: 3,
    model: EMBEDDING_MODEL
  })
});

// Deliberately return candidates without applying
// repository-side filters.
//
// This simulates a broken or overly broad vector query.
// The retrieval service must independently enforce
// tenant ownership and requested document scope.
mockModule(vectorPath, {
  searchVectors: async args => {
    vectorCalls.push(args);
    return candidates;
  }
});

// Mock metadata lookup, including intentionally
// incorrect responses for security testing.
mockModule(documentPath, {
  getDocument: async (tenantId, documentId) => {
    documentCalls.push({ tenantId, documentId });
    return metadata.get(documentId) || null;
  }
});

mockModule(auditPath, {
  saveAuditEvent: async event => {
    auditEvents.push(structuredClone(event));
  }
});

// Load the real retrieval implementation.
delete require.cache[retrievalPath];

const { retrieveContext } = require(retrievalPath);

test.beforeEach(() => {
  candidates = [];
  metadata = new Map();
  vectorCalls = [];
  documentCalls = [];
  auditEvents = [];
});

async function retrieve(documentId = DOC_A) {
  return retrieveContext({
    query: "What does the document say about annual leave?",
    tenantId: TENANT_A,
    requestId: crypto.randomUUID(),
    documentId,
    limit: 5
  });
}

function assertOnlyDocumentA(response) {
  for (const result of response.results) {
    assert.equal(result.document_id, DOC_A);
    assert.equal(result.citation.document_id, DOC_A);
    assert.notEqual(result.citation.document_id, DOC_B);
    assert.ok(!result.text.includes("SECRET_DOCUMENT_B"));
  }
}

function assertRequestedScope() {
  assert.ok(vectorCalls.length > 0);

  for (const call of vectorCalls) {
    assert.equal(call.tenantId, TENANT_A);
    assert.equal(call.documentId, DOC_A);
  }
}

// C37: Authorized chunks are returned.
test("C37: requested document chunks accepted", async () => {
  metadata.set(DOC_A, makeDocument());

  candidates = [makeChunk()];

  const response = await retrieve();

  assert.equal(response.results_count, 1);
  assert.equal(response.results.length, 1);

  assertOnlyDocumentA(response);
  assertRequestedScope();
});

// C38: Vector repository accidentally returns B.
test("C38: foreign document candidate rejected", async () => {
  metadata.set(DOC_A, makeDocument());

  metadata.set(
    DOC_B,
    makeDocument({
      tenantId: TENANT_A,
      documentId: DOC_B,
      originalName: "document-b.pdf"
    })
  );

  candidates = [
    makeChunk({
      documentId: DOC_B,
      text: "SECRET_DOCUMENT_B: restricted information."
    })
  ];

  const response = await retrieve();

  assert.equal(response.results_count, 0);
  assert.deepEqual(response.results, []);
  assertRequestedScope();
});

// C39: Metadata ID doesn't match the requested ID.
test("C39: mismatched metadata document ID rejected", async () => {
  metadata.set(
    DOC_A,
    makeDocument({ documentId: DOC_B })
  );

  await assert.rejects(
    () => retrieve(),
    { message: "DOCUMENT_NOT_AVAILABLE" }
  );

  assert.equal(vectorCalls.length, 0);
});

// C40: Metadata unexpectedly belongs to Tenant B.
test("C40: foreign tenant metadata rejected", async () => {
  metadata.set(
    DOC_A,
    makeDocument({
      tenantId: TENANT_B,
      documentId: DOC_A
    })
  );

  await assert.rejects(
    () => retrieve(),
    { message: "DOCUMENT_NOT_AVAILABLE" }
  );

  assert.equal(vectorCalls.length, 0);
});

// C41: Citation must match requested document.
test("C41: returned citation preserves document scope", async () => {
  metadata.set(DOC_A, makeDocument());

  candidates = [
    makeChunk({
      documentId: DOC_A,
      chunkIndex: 3,
      text: "Annual leave is 24 days."
    })
  ];

  const response = await retrieve();

  assert.equal(response.results_count, 1);

  const result = response.results[0];

  assert.equal(result.document_id, DOC_A);
  assert.equal(result.citation.document_id, DOC_A);
  assert.equal(result.citation.chunk_index, 3);
  assert.equal(result.citation.page_number, 2);
  assert.equal(
    result.citation.document_name,
    "document-a.pdf"
  );

  assertRequestedScope();
});

// C42: A poisoned result set includes both A and B.
test("C42: mixed document results filtered", async () => {
  metadata.set(DOC_A, makeDocument());

  metadata.set(
    DOC_B,
    makeDocument({
      tenantId: TENANT_A,
      documentId: DOC_B,
      originalName: "document-b.pdf"
    })
  );

  candidates = [
    makeChunk({
      documentId: DOC_A,
      chunkIndex: 0
    }),
    makeChunk({
      documentId: DOC_B,
      chunkIndex: 1,
      text: "SECRET_DOCUMENT_B: private payroll data."
    }),
    makeChunk({
      documentId: DOC_A,
      chunkIndex: 2,
      text: "Annual leave approval requires manager consent."
    })
  ];

  const response = await retrieve();

  assert.equal(response.results_count, 2);
  assert.equal(response.results.length, 2);

  assertOnlyDocumentA(response);
  assertRequestedScope();

  const output = JSON.stringify(response);

  assert.ok(!output.includes("SECRET_DOCUMENT_B"));
  assert.ok(!output.includes(DOC_B));

  // Both returned results must be from Document A.
  assert.deepEqual(
    response.results.map(r => r.chunk_index),
    [0, 2]
  );
});

