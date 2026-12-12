import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_CONFIG_BYTES = 1024 * 1024;

export async function prepareFunasrModelConfig({ bundledConfig, modelsRoot, destinationRoot }) {
  for (const [name, value] of Object.entries({ bundledConfig, modelsRoot, destinationRoot })) {
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new Error(`FunASR ${name} must be an absolute path.`);
    }
  }
  const metadata = await lstat(bundledConfig);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_CONFIG_BYTES) {
    throw new Error("Bundled FunASR config is invalid.");
  }
  let config;
  try {
    config = JSON.parse(await readFile(bundledConfig, "utf8"));
  } catch (error) {
    throw new Error("Bundled FunASR config is invalid.", { cause: error });
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Bundled FunASR config is invalid.");
  }
  await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  const destination = path.join(destinationRoot, "config.json");
  const temporary = path.join(destinationRoot, `.config-${randomUUID()}.tmp`);
  const body = `${JSON.stringify({ ...config, models_dir: path.resolve(modelsRoot) }, null, 2)}\n`;
  try {
    await writeFile(temporary, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return destination;
}
