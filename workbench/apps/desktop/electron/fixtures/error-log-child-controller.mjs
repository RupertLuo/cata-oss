import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Test-owned children: register shutdown before the caller registers root removal.
export function startLogChild(context, arguments_) {
  const fixture = fileURLToPath(
    new URL("./error-log-child.mjs", import.meta.url),
  );
  const child = spawn(process.execPath, [fixture, ...arguments_], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const firstMessage = new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
  });
  const exited = new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal, stderr }));
    child.once("error", reject);
  });
  // A failed first-message assertion must still reap this child before its root is removed.
  // Install the close listener before cleanup can signal even an already-exiting child.
  const closed = new Promise((resolve) => child.once("close", resolve));
  void exited.catch(() => {}); // firstMessage may report a spawn failure before exited is awaited.
  context.after(
    async () => {
      if (
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        child.kill("SIGKILL");
      }
      await closed;
    },
    { timeout: 5_000 },
  );
  return { child, exited, firstMessage };
}
