const {
  S3Client,
  GetBucketLocationCommand
} = require("@aws-sdk/client-s3");

const s3 = new S3Client({
  region: process.env.S3_REGION || "ap-south-1",
  maxAttempts: 2
});

async function verifyS3() {
  const bucket = process.env.S3_BUCKET;

  if (!bucket) {
    throw new Error("S3_BUCKET is missing");
  }

  const response = await s3.send(
    new GetBucketLocationCommand({
      Bucket: bucket
    })
  );

  const region = response.LocationConstraint || "us-east-1";

  if (region !== process.env.S3_REGION) {
    throw new Error(
      `S3 region mismatch: bucket=${region}`
    );
  }

  console.log("S3 bucket configuration verified");

  return {
    bucket,
    region
  };
}

module.exports = {
  s3,
  verifyS3
};
