import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outIndex = process.argv.indexOf("--out");
const output = outIndex >= 0
  ? resolve(process.argv[outIndex + 1])
  : resolve(repoRoot, "apps/catalyst-desktop/src/generated/protocol");
const result = spawnSync(
  "cargo",
  ["run", "-p", "catalyst-app-server", "--", "generate-ts", "--out", output],
  { cwd: repoRoot, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
