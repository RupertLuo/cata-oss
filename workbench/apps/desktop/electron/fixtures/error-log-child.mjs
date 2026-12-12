import {
  lstat,
  mkdir,
  open as openFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";

import { openErrorLog } from "../error-log.mjs";

const [mode, root, prefix = "child", rawCount = "0"] = process.argv.slice(2);

if (mode === "stale-lock") {
  const fileSystem = {
    lstat,
    mkdir,
    async open(...arguments_) {
      process.send?.({ status: "lock-acquired" });
      await new Promise(() => {});
      return openFile(...arguments_);
    },
    realpath,
    rename,
    stat,
    unlink,
  };
  openErrorLog(root, {
    fileSystem,
  });
  setInterval(() => undefined, 1_000);
  await new Promise(() => {});
}

if (mode !== "write") throw new Error("Unknown error-log child mode.");
const count = Number.parseInt(rawCount, 10);
if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid child record count.");

const writer = openErrorLog(root);
process.send?.({ status: "ready" });
await new Promise((resolve) => process.once("message", resolve));
for (let index = 0; index < count; index += 1) {
  const accepted = writer.write({
    level: index % 2 === 0 ? "error" : "warn",
    source: "native",
    operation: "native.childProcess",
    code: `${prefix}_${index}`,
    message: `password=${prefix}-child-secret ${prefix}-${"x".repeat(1_850)}`,
  });
  if (!accepted) throw new Error("Child diagnostic queue filled unexpectedly.");
  if (index % 64 === 63) await writer.flush();
}
const summary = await writer.close();
if (summary.persisted !== count || summary.dropped !== 0 || summary.rejected !== 0) {
  throw new Error(`Child diagnostic writes were not fully persisted: ${JSON.stringify(summary)}`);
}
process.send?.({ status: "complete" });
