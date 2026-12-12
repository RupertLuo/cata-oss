#!/usr/bin/env node

import OSS from "ali-oss";

import {
  redactDesktopRuntimeSecrets,
  validateDesktopRuntimeOssEnvironment,
  verifyDesktopRuntimePublisherEnvironment,
} from "./desktop-runtime-oss.mjs";

async function run() {
  if (process.argv.length !== 3 || process.argv[2] !== "--verify-only") {
    throw new Error("usage: verify-desktop-runtime-oss.mjs --verify-only");
  }
  const config = validateDesktopRuntimeOssEnvironment(process.env);
  const client = new OSS({
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: "oss-cn-hangzhou",
    secure: true,
    timeout: 60_000,
  });
  const verified = await verifyDesktopRuntimePublisherEnvironment({
    client,
    environment: process.env,
  });
  process.stdout.write(`${JSON.stringify(verified)}\n`);
}

run().catch((error) => {
  process.stderr.write(`${redactDesktopRuntimeSecrets(
    error instanceof Error ? error.message : "OSS immutable publication preflight failed",
  )}\n`);
  process.exitCode = 1;
});
