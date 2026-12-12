import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const engineRoot = fileURLToPath(new URL("..", import.meta.url));
const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "pnpm";
const args = process.platform === "win32"
  ? ["/d", "/s", "/c", "pnpm --filter @genoffice/office-runtime run test"]
  : ["--filter", "@genoffice/office-runtime", "run", "test"];
const result = spawnSync(command, args, {
  cwd: engineRoot,
  env: process.env,
  stdio: "inherit",
});

if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = result.status ?? 1;
