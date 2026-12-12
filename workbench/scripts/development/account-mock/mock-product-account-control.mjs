#!/usr/bin/env node

import net from "node:net";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import {
  MOCK_PRODUCT_ACCOUNT_STATES,
  mockProductAccountControlDescriptorPath,
} from "../../../apps/desktop/electron/mock-product-account-control.mjs";

const dataRootIndex = process.argv.indexOf("--data-root");
const stateIndex = process.argv.indexOf("--state");
const dataRoot = dataRootIndex >= 0 ? process.argv[dataRootIndex + 1] : null;
const state = stateIndex >= 0 ? process.argv[stateIndex + 1] : null;
if (!dataRoot || !state || !MOCK_PRODUCT_ACCOUNT_STATES.includes(state)) {
  console.error("usage: node scripts/mock-product-account-control.mjs --data-root <absolute-path> --state <state>");
  process.exit(2);
}
if (!path.isAbsolute(dataRoot)) {
  console.error("Mock Product Account data root must be absolute.");
  process.exit(2);
}

let descriptor;
try {
  const descriptorPath = mockProductAccountControlDescriptorPath(dataRoot);
  const metadata = await lstat(descriptorPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 4096) {
    throw new Error("unsafe descriptor");
  }
  descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
} catch {
  console.error("Mock Product Account controller descriptor is invalid.");
  process.exit(1);
}
if (!descriptor
  || Object.keys(descriptor).length !== 4
  || descriptor.schemaVersion !== 1
  || descriptor.address !== "127.0.0.1"
  || !Number.isSafeInteger(descriptor.port)
  || descriptor.port < 1
  || descriptor.port > 65_535
  || typeof descriptor.token !== "string"
  || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(descriptor.token)) {
  console.error("Mock Product Account controller descriptor is invalid.");
  process.exit(1);
}
const socket = net.createConnection({ host: descriptor.address, port: descriptor.port });
let response = "";
socket.setEncoding("utf8");
socket.setTimeout(5_000, () => socket.destroy(new Error("controller timeout")));
socket.on("connect", () => socket.write(`${JSON.stringify({ token: descriptor.token, state })}\n`));
socket.on("data", (chunk) => {
  response += chunk;
  if (Buffer.byteLength(response, "utf8") > 4096) socket.destroy(new Error("controller response too large"));
});
socket.on("end", () => {
  let result;
  try {
    result = JSON.parse(response);
  } catch {
    result = null;
  }
  if (result?.ok === true) process.exit(0);
  console.error("Mock Product Account transition failed.");
  process.exit(1);
});
socket.on("error", () => {
  console.error("Mock Product Account controller is unavailable.");
  process.exit(1);
});
