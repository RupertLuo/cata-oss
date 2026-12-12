import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateDiagnosticRecordInput } from "./error-log.mjs";

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function matchesExpectedUrl(url, { development, devOrigin, packagedRoot }) {
  try {
    const candidate = new URL(url);
    if (candidate.username || candidate.password) return false;
    if (development) {
      const expected = new URL(devOrigin);
      return (candidate.protocol === "http:" || candidate.protocol === "https:")
        && candidate.origin === expected.origin;
    }
    const expectedRoot = fileURLToPath(new URL(packagedRoot));
    if (candidate.protocol !== "file:") return false;
    return isContained(expectedRoot, fileURLToPath(candidate));
  } catch {
    return false;
  }
}

export function isAuthorizedDiagnosticEvent(event, {
  mainWindow,
  development,
  devOrigin,
  packagedRoot,
}) {
  try {
    if (mainWindow === null || mainWindow === undefined || mainWindow.isDestroyed()) return false;
    const expectedContents = mainWindow.webContents;
    if (expectedContents === null || expectedContents === undefined || expectedContents.isDestroyed()) return false;
    if (event?.sender !== expectedContents) return false;
    if (event.senderFrame === null || event.senderFrame === undefined) return false;
    if (event.senderFrame !== expectedContents.mainFrame) return false;
    return matchesExpectedUrl(event.senderFrame.url, { development, devOrigin, packagedRoot });
  } catch {
    return false;
  }
}

export function createDiagnosticRecordHandler({
  writer,
  mainWindow: getMainWindow,
  development,
  devOrigin,
  packagedRoot,
  enrich = (record) => record,
}) {
  return (event, record) => {
    if (!isAuthorizedDiagnosticEvent(event, {
      mainWindow: getMainWindow(),
      development,
      devOrigin,
      packagedRoot,
    })) {
      throw new Error("Unauthorized diagnostics sender.");
    }
    if (record !== null
      && (typeof record === "object" || typeof record === "function")
      && Object.hasOwn(record, "timestamp")) {
      throw new TypeError("Invalid diagnostic record.");
    }
    validateDiagnosticRecordInput(record);
    const enriched = enrich(record);
    validateDiagnosticRecordInput(enriched);
    return writer.write(enriched);
  };
}
