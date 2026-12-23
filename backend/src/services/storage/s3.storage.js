"use strict";

// Optional archive of uploaded originals. When S3_BUCKET is not set,
// files are processed in memory and not kept.

const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const config = require("../../config/env");

const enabled = Boolean(config.s3.bucket);
const client = enabled ? new S3Client({ region: config.s3.region, maxAttempts: 2 }) : null;

async function saveOriginal({ documentId, buffer, contentType, extension }) {
  if (!enabled) return null;

  const key = `documents/${documentId}/original${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: config.s3.bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType
  }));

  return key;
}

async function deleteOriginal(key) {
  if (!enabled || !key) return;

  await client.send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }));
}

module.exports = { saveOriginal, deleteOriginal };
