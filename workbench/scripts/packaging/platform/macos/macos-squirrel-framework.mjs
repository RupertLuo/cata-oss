import { access, cp, rm } from "node:fs/promises";
import path from "node:path";

export const REQUIRED_SQUIRREL_MAC_COMMIT =
  "c4a95b0ca79af353f1f90aa440ac4ea159c0bd9d";

export async function installSquirrelFramework({ appPath, sourceFramework }) {
  const sourceBinary = path.join(sourceFramework, "Versions", "A", "Squirrel");
  await access(sourceBinary);

  const targetFramework = path.join(
    appPath,
    "Contents",
    "Frameworks",
    "Squirrel.framework",
  );
  await rm(targetFramework, { recursive: true, force: true });
  await cp(sourceFramework, targetFramework, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  });
}
