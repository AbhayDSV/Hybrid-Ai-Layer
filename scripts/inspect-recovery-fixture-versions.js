
require("dotenv").config();

const {
  ListObjectVersionsCommand,
  S3Client
} = require("@aws-sdk/client-s3");

const {
  connectMongoDB,
  closeMongoDB
} = require("../src/config/mongodb");

const TENANT_ID = "tenant-demo-001";

const FIXTURE_ID =
  "64ade163-595f-400d-92b8-76195d0107c7";

const SOURCE_ID =
  "dfba677f-3fa8-483c-911a-7cbb0de96da5";

async function main() {
  if (process.env.DEV_TENANT_ID !== TENANT_ID) {
    throw new Error("UNEXPECTED_TEST_TENANT");
  }

  const s3 = new S3Client({
    region: process.env.S3_REGION || "ap-south-1"
  });

  try {
    const db = await connectMongoDB();

    const documents = db.collection("documents");

    const fixture = await documents.findOne({
      tenantId: TENANT_ID,
      documentId: FIXTURE_ID,
      sourceDocumentId: SOURCE_ID,
      recoveryTestFixture: true
    });

    const original = await documents.findOne({
      tenantId: TENANT_ID,
      documentId: SOURCE_ID,
      recoveryTestFixture: { $ne: true }
    });

    if (!fixture || !original) {
      throw new Error("FIXTURE_OR_SOURCE_NOT_FOUND");
    }

    const extension =
      fixture.contentType === "application/pdf"
        ? ".pdf"
        : fixture.contentType ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? ".docx"
          : null;

    if (!extension) {
      throw new Error("UNSUPPORTED_FIXTURE_TYPE");
    }

    const expectedFixtureKey =
      `tenants/${TENANT_ID}/documents/${FIXTURE_ID}/original${extension}`;

    const expectedSourcePrefix =
      `tenants/${TENANT_ID}/documents/${SOURCE_ID}/`;

    if (
      fixture.s3Bucket !== process.env.S3_BUCKET ||
      original.s3Bucket !== process.env.S3_BUCKET ||
      fixture.s3Key !== expectedFixtureKey ||
      !original.s3Key?.startsWith(expectedSourcePrefix) ||
      fixture.s3Key === original.s3Key
    ) {
      throw new Error("S3_KEY_SAFETY_CHECK_FAILED");
    }

    const versions = [];
    const deleteMarkers = [];

    let keyMarker;
    let versionIdMarker;

    do {
      const page = await s3.send(
        new ListObjectVersionsCommand({
          Bucket: fixture.s3Bucket,
          Prefix: expectedFixtureKey,
          ...(keyMarker
            ? { KeyMarker: keyMarker }
            : {}),
          ...(versionIdMarker
            ? { VersionIdMarker: versionIdMarker }
            : {})
        })
      );

      // Prefix matching can also return keys with
      // extra suffixes. Accept ONLY the exact key.
      const exactVersions =
        (page.Versions || []).filter(
          item => item.Key === expectedFixtureKey
        );

      const exactMarkers =
        (page.DeleteMarkers || []).filter(
          item => item.Key === expectedFixtureKey
        );

      versions.push(...exactVersions);
      deleteMarkers.push(...exactMarkers);

      if (page.IsTruncated) {
        if (
          !page.NextKeyMarker ||
          page.NextKeyMarker === keyMarker &&
          page.NextVersionIdMarker === versionIdMarker
        ) {
          throw new Error(
            "S3_VERSION_PAGINATION_INVALID"
          );
        }

        keyMarker = page.NextKeyMarker;
        versionIdMarker = page.NextVersionIdMarker;
      } else {
        keyMarker = null;
        versionIdMarker = null;
      }
    } while (keyMarker);

    if (
      versions.length === 0 &&
      deleteMarkers.length === 0
    ) {
      throw new Error("FIXTURE_S3_OBJECT_NOT_FOUND");
    }

    const versionIds = versions.map(
      item => item.VersionId || null
    );

    const markerIds = deleteMarkers.map(
      item => item.VersionId || null
    );

    console.log(JSON.stringify({
      mode: "read_only",
      verification: "passed",
      tenantId: TENANT_ID,
      fixtureDocumentId: FIXTURE_ID,
      originalDocumentId: SOURCE_ID,
      originalKeyProtected: true,
      fixtureObjectKey: expectedFixtureKey,
      versionCount: versions.length,
      deleteMarkerCount: deleteMarkers.length,
      versionIds,
      deleteMarkerIds: markerIds,
      deletionPerformed: false
    }, null, 2));

  } finally {
    s3.destroy();
    await closeMongoDB();
  }
}

main().catch(error => {
  console.error("FIXTURE_VERSION_INSPECTION_FAILED", {
    errorType: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

