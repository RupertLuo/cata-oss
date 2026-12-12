import { randomUUID } from "node:crypto";
import { lstat, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const MAX_COMMAND_BYTES = 4096;
const CONTROL_SOCKET_TIMEOUT_MS = 5_000;
export const MOCK_PRODUCT_ACCOUNT_STATES = Object.freeze([
  "signedOut",
  "activeA",
  "activeB",
  "expired",
  "revoked",
  "switching",
  "degraded",
  "serviceRecovery",
]);
const ALLOWED_STATES = new Set(MOCK_PRODUCT_ACCOUNT_STATES);

const CONTROL_DESCRIPTOR_FILE = ".catalyst-mock-product-account-control.json";

export function mockProductAccountControlDescriptorPath(dataRoot) {
  if (!path.isAbsolute(dataRoot)) throw new Error("Mock Product Account data root must be absolute.");
  return path.join(dataRoot, CONTROL_DESCRIPTOR_FILE);
}

export async function startMockProductAccountControlServer({
  dataRoot,
  transition,
  createServer = net.createServer,
}) {
  if (typeof transition !== "function") {
    throw new Error("Mock Product Account transition handler is required.");
  }
  const descriptorPath = mockProductAccountControlDescriptorPath(dataRoot);
  await removeStaleDescriptor(descriptorPath);
  const token = randomUUID();
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffered = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.setTimeout?.(CONTROL_SOCKET_TIMEOUT_MS, () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      if (handled) {
        socket.destroy();
        return;
      }
      buffered += chunk;
      if (Buffer.byteLength(buffered, "utf8") > MAX_COMMAND_BYTES) {
        socket.destroy();
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      const line = buffered.slice(0, newline);
      if (buffered.slice(newline + 1).trim()) {
        socket.destroy();
        return;
      }
      handled = true;
      buffered = "";
      void respondToMockProductAccountControl(socket, line, token, transition).catch((error) => {
        // error-policy: best-effort response fallback records an otherwise-unexpected controller failure
        recordElectronBestEffortFailure("mock-account-control.response-fallback", error);
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Mock Product Account controller address is invalid.");
  }
  try {
    await writeFile(descriptorPath, `${JSON.stringify({
      schemaVersion: 1,
      address: "127.0.0.1",
      port: address.port,
      token,
    })}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    const cleanupErrors = (await Promise.allSettled([
      unlinkDescriptorIfPresent(descriptorPath),
      closeServer(server),
    ]))
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "Mock Product Account controller startup and cleanup failed.",
      );
    }
    throw error;
  }
  const handleServerError = (error) => {
    // error-policy: best-effort controller failure diagnostics preserve the bounded local-only control surface
    recordElectronBestEffortFailure("mock-account-control.server", error);
    for (const socket of sockets) socket.destroy();
    void unlinkDescriptorIfPresent(descriptorPath).catch((cleanupError) => {
      // error-policy: best-effort descriptor cleanup cannot replace the already-recorded controller failure
      recordElectronBestEffortFailure("mock-account-control.descriptor.cleanup", cleanupError);
    });
  };
  server.on("error", handleServerError);
  let stopped = false;
  return {
    descriptorPath,
    async stop() {
      if (stopped) return;
      stopped = true;
      server.off("error", handleServerError);
      for (const socket of sockets) socket.destroy();
      const cleanupErrors = (await Promise.allSettled([
        unlinkDescriptorIfPresent(descriptorPath),
        closeServer(server),
      ]))
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, "Mock Product Account controller cleanup failed.");
      }
    },
  };
}

export async function dispatchMockProductAccountControl(line, token, transition) {
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    throw new Error("Mock Product Account control command is invalid.");
  }
  if (!command
    || Object.keys(command).length !== 2
    || command.token !== token
    || !ALLOWED_STATES.has(command.state)) {
    throw new Error("Mock Product Account control command is invalid.");
  }
  await transition(command.state);
}

async function respondToMockProductAccountControl(socket, line, token, transition) {
  let response = '{"ok":true}\n';
  try {
    await dispatchMockProductAccountControl(line, token, transition);
  } catch (error) {
    // error-policy: best-effort transition diagnostics accompany the bounded driver-visible rejection
    recordElectronBestEffortFailure("mock-account-control.transition", error);
    response = '{"ok":false,"code":"mock_product_account_control_failed"}\n';
  }
  try {
    socket.end(response);
  } catch (error) {
    // error-policy: best-effort response diagnostics cannot change the completed authority transition
    recordElectronBestEffortFailure("mock-account-control.response", error);
  }
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function unlinkDescriptorIfPresent(descriptorPath) {
  try {
    await unlink(descriptorPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function removeStaleDescriptor(descriptorPath) {
  try {
    const metadata = await lstat(descriptorPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("Mock Product Account control endpoint is unsafe.");
    }
    await unlink(descriptorPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
