"use strict";

// AWS preflight: verifies the credentials and permissions the gateway needs.
// Usage: npm run check:aws
// Never prints secret values.

require("dotenv").config({ quiet: true });

const {
  BedrockRuntimeClient,
  ConverseCommand
} = require("@aws-sdk/client-bedrock-runtime");
const { S3Client, HeadBucketCommand } = require("@aws-sdk/client-s3");
const { SQSClient, GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");

const profile = process.env.AWS_PROFILE || "(default chain)";
const region = process.env.AWS_REGION || "ap-south-1";

const HINTS = {
  CredentialsProviderError:
    `No credentials found for profile "${profile}". Run: aws configure --profile ${profile}`,
  UnrecognizedClientException:
    "Access key is invalid. Re-run aws configure with a valid key.",
  InvalidClientTokenId:
    "Access key is invalid or deactivated in IAM.",
  ExpiredTokenException:
    "Session expired. For SSO run: aws sso login --profile " + profile,
  AccessDeniedException:
    "IAM user lacks permission (or Bedrock model access is not enabled in the console).",
  AccessDenied: "IAM user lacks permission for this resource.",
  Forbidden: "IAM user lacks permission for this bucket.",
  NotFound: "Bucket not found in this account/region.",
  ValidationException:
    "BEDROCK_MODEL_ID is not valid in this region. Check the model/inference profile ID.",
  ResourceNotFoundException: "Model ID not found in this region.",
  "AWS.SimpleQueueService.NonExistentQueue": "Queue URL does not exist.",
  QueueDoesNotExist: "Queue URL does not exist."
};

async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`);
    return true;
  } catch (error) {
    const key = error.name || error.Code;
    console.log(`  FAIL  ${name} — ${key}: ${error.message}`);
    if (HINTS[key]) console.log(`        hint: ${HINTS[key]}`);
    return false;
  }
}

async function main() {
  console.log(`AWS profile: ${profile}`);
  console.log(`AWS region:  ${region}\n`);

  const bedrock = new BedrockRuntimeClient({ region, maxAttempts: 1 });

  const credsOk = await check("Credentials", async () => {
    const creds = await bedrock.config.credentials();
    return `access key ending ...${creds.accessKeyId.slice(-4)}`;
  });

  if (!credsOk) {
    process.exitCode = 1;
    return;
  }

  const results = [];

  results.push(await check("Bedrock", async () => {
    if (!process.env.BEDROCK_MODEL_ID) {
      throw Object.assign(new Error("BEDROCK_MODEL_ID is not set"), {
        name: "ConfigError"
      });
    }
    await bedrock.send(new ConverseCommand({
      modelId: process.env.BEDROCK_MODEL_ID,
      messages: [{ role: "user", content: [{ text: "Reply with OK" }] }],
      inferenceConfig: { maxTokens: 5 }
    }));
    return process.env.BEDROCK_MODEL_ID;
  }));

  if (process.env.S3_BUCKET) {
    results.push(await check("S3", async () => {
      const s3 = new S3Client({
        region: process.env.S3_REGION || region,
        maxAttempts: 1
      });
      await s3.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET }));
      return process.env.S3_BUCKET;
    }));
  }

  if (process.env.SQS_DOCUMENT_PROCESSING_QUEUE_URL) {
    results.push(await check("SQS", async () => {
      const sqs = new SQSClient({ region, maxAttempts: 1 });
      await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: process.env.SQS_DOCUMENT_PROCESSING_QUEUE_URL,
        AttributeNames: ["QueueArn"]
      }));
      return "queue reachable";
    }));
  }

  if (results.some(ok => !ok)) process.exitCode = 1;
  else console.log("\nAll AWS checks passed.");
}

main();
