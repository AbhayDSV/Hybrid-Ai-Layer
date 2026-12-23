
require("dotenv").config();

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

async function main() {
  const tenantId = process.env.DEV_TENANT_ID;

  if (
    typeof tenantId !== "string" ||
    !tenantId.trim()
  ) {
    throw new Error("DEV_TENANT_ID_REQUIRED");
  }

  try {
    const db = await connectMongoDB();

    const documents = await db.collection("documents")
      .find(
        {
          tenantId,
          status: "uploaded",
          embeddingStatus: "pending"
        },
        {
          projection: {
            _id: 0,
            documentId: 1,
            checksumSha256: 1,
            s3Key: 1,
            s3Bucket: 1
          }
        }
      )
      .limit(10)
      .toArray();

    const results = [];

    for (const doc of documents) {
      const expectedPrefix =
        `tenants/${tenantId}/documents/${doc.documentId}/`;

      const metadataValid =
        typeof doc.checksumSha256 === "string" &&
        /^[a-f0-9]{64}$/i.test(doc.checksumSha256) &&
        doc.s3Bucket === process.env.S3_BUCKET &&
        typeof doc.s3Key === "string" &&
        doc.s3Key.startsWith(expectedPrefix);

      const outboxCount = await db
        .collection("document_processing_outbox")
        .countDocuments({
          tenantId,
          documentId: doc.documentId,
          documentChecksum:
            typeof doc.checksumSha256 === "string"
              ? doc.checksumSha256.toLowerCase()
              : null
        });

      results.push({
        documentId: doc.documentId,
        metadataValid,
        matchingOutboxCount: outboxCount,
        missingOutbox: metadataValid && outboxCount === 0
      });
    }

    console.log(JSON.stringify({
      tenantId,
      inspectedDocuments: results.length,
      documents: results
    }, null, 2));

  } finally {
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("RECOVERY_INSPECTION_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

