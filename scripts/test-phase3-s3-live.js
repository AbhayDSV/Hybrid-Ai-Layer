
"use strict";

require("dotenv").config();

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} = require("@aws-sdk/client-s3");

const REGION = "ap-south-1";

async function main() {
  if (
    process.env.SQS_PUBLISHER_ENABLED !== "false" ||
    process.env.SQS_CONSUMER_ENABLED !== "false"
  ) {
    throw new Error("PRODUCTION_SQS_MUST_BE_DISABLED");
  }

  const bucket = process.env.PHASE3_TEST_S3_BUCKET;
  const productionBucket = process.env.S3_BUCKET;

  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket === productionBucket ||
    !productionBucket
  ) {
    throw new Error("DEDICATED_TEST_BUCKET_REQUIRED");
  }

  const file = await fs.readFile(
    "test-files/phase3-sample.pdf"
  );

  assert.ok(file.length > 0);
  assert.ok(file.length <= 10 * 1024 * 1024);

  const checksum = crypto
    .createHash("sha256")
    .update(file)
    .digest("hex");

  const key =
    `phase3-isolated-test/${crypto.randomUUID()}.pdf`;

  console.log("PHASE3_S3_PREFLIGHT", {
    bucket,
    key,
    bytes: file.length,
    region: REGION
  });

  if (!process.argv.includes("--apply")) {
    console.log("PHASE3_S3_DRY_RUN");
    console.log("No AWS operations performed");
    return;
  }

  const s3 = new S3Client({
    region: REGION,
    maxAttempts: 1
  });

  let uploadAttempted = false;
  let operationError = null;
  let cleanupError = null;

  try {
    uploadAttempted = true;

    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: file,
      ContentType: "application/pdf",
      Metadata: {
        "phase3-test": "true",
        "sha256": checksum
      }
    }));

    console.log("PASS C275: S3 test PDF uploaded");

    const response = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key
      })
    );

    const downloaded = Buffer.from(
      await response.Body.transformToByteArray()
    );

    assert.equal(downloaded.length, file.length);

    console.log("PASS C276: S3 object retrieved");

    const downloadedChecksum = crypto
      .createHash("sha256")
      .update(downloaded)
      .digest("hex");

    assert.equal(downloadedChecksum, checksum);
    assert.deepEqual(downloaded, file);

    console.log("PASS C277: SHA-256 verified");

  } catch (error) {
    operationError = error;
  } finally {
    if (uploadAttempted) {
      try {
        // This key is generated uniquely by this run.
        await s3.send(new DeleteObjectCommand({
          Bucket: bucket,
          Key: key
        }));

        // Verify the current object is inaccessible.
        try {
          await s3.send(new HeadObjectCommand({
            Bucket: bucket,
            Key: key
          }));

          throw new Error(
            "S3_TEST_OBJECT_STILL_ACCESSIBLE"
          );
        } catch (error) {
          if (
            error.name !== "NotFound" &&
            error.name !== "NoSuchKey" &&
            error.$metadata?.httpStatusCode !== 404
          ) {
            throw error;
          }
        }

        console.log(
          "PASS C278: Test object cleanup confirmed"
        );
      } catch (error) {
        cleanupError = error;
        console.error("S3_CLEANUP_FAILED", {
          bucket,
          key,
          error: error.message
        });
      }
    }

    s3.destroy();
  }

  if (cleanupError) {
    throw new Error(
      "S3_TEST_CLEANUP_REQUIRES_ATTENTION",
      { cause: cleanupError }
    );
  }

  if (operationError) {
    throw operationError;
  }

  console.log("PHASE3_S3_INTEGRATION_PASSED");
}

main().catch(error => {
  console.error("PHASE3_S3_TEST_FAILED", {
    name: error.name,
    message: error.message
  });

  process.exitCode = 1;
});

