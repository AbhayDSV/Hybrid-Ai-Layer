
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDocumentRecoveryRepository
} = require("../src/repositories/document-recovery.repository");

function makeDb(documents) {
  return {
    collection(name) {
      assert.equal(name, "documents");

      return {
        find(filter) {
          return {
            sort() {
              return {
                limit() {
                  return {
                    async toArray() {
                      return documents.filter(doc =>
                        doc.tenantId === filter.tenantId &&
                        doc.status === "uploaded" &&
                        doc.embeddingStatus === "pending"
                      );
                    }
                  };
                }
              };
            }
          };
        }
      };
    }
  };
}

test("C46: recovery scanner keeps tenant isolation", async () => {
  const previousBucket = process.env.S3_BUCKET;
  process.env.S3_BUCKET = "test-private-bucket";

  try {
    const documents = [
      {
        _id: { toString: () => "000000000000000000000001" },
        tenantId: "tenant-a",
        documentId: "doc-a",
        status: "uploaded",
        embeddingStatus: "pending",
        checksumSha256: "a".repeat(64),
        s3Bucket: "test-private-bucket",
        s3Key: "tenants/tenant-a/documents/doc-a/original.pdf"
      },
      {
        _id: { toString: () => "000000000000000000000002" },
        tenantId: "tenant-b",
        documentId: "doc-b",
        status: "uploaded",
        embeddingStatus: "pending",
        checksumSha256: "b".repeat(64),
        s3Bucket: "test-private-bucket",
        s3Key: "tenants/tenant-b/documents/doc-b/original.pdf"
      }
    ];

    const repository =
      createDocumentRecoveryRepository(makeDb(documents));

    const result = await repository.findRecoveryCandidates({
      tenantId: "tenant-a"
    });

    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].documentId, "doc-a");
    assert.equal(result.candidates[0].tenantId, "tenant-a");
    assert.equal(result.nextCursor, null);
  } finally {
    if (previousBucket === undefined) {
      delete process.env.S3_BUCKET;
    } else {
      process.env.S3_BUCKET = previousBucket;
    }
  }
});

test("C47: missing tenant ID is rejected", async () => {
  const repository =
    createDocumentRecoveryRepository(makeDb([]));

  await assert.rejects(
    repository.findRecoveryCandidates({
      tenantId: ""
    }),
    { message: "TENANT_ID_REQUIRED" }
  );
});

