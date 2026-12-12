import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative)
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`));
}

export async function materializeSafeFileSymlinks(root) {
  const resolvedRoot = path.resolve(root);
  const rootItem = await lstat(resolvedRoot);
  if (!rootItem.isDirectory() || rootItem.isSymbolicLink()) {
    throw new Error(`Runtime root is not an ordinary directory: ${resolvedRoot}`);
  }
  const canonicalRoot = await realpath(resolvedRoot);
  const links = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const pathname = path.join(directory, entry.name);
      const item = await lstat(pathname);
      if (item.isSymbolicLink()) links.push(pathname);
      else if (item.isDirectory()) await walk(pathname);
      else if (!item.isFile()) throw new Error(`Runtime contains a non-file entry: ${pathname}`);
    }
  };
  await walk(resolvedRoot);

  const materialized = [];
  for (const pathname of links.sort()) {
    const linkTarget = await readlink(pathname);
    if (path.isAbsolute(linkTarget)) {
      throw new Error(`absolute symbolic link is forbidden in Runtime: ${path.relative(resolvedRoot, pathname)}`);
    }
    let canonicalTarget;
    try {
      canonicalTarget = await realpath(pathname);
    } catch (error) {
      throw new Error(`dangling or cyclic symbolic link is forbidden in Runtime: ${path.relative(resolvedRoot, pathname)}`, { cause: error });
    }
    if (!isInside(canonicalRoot, canonicalTarget)) {
      throw new Error(`symbolic link escapes the Runtime root: ${path.relative(resolvedRoot, pathname)}`);
    }
    const targetItem = await lstat(canonicalTarget);
    if (targetItem.isDirectory()) {
      throw new Error(`directory symbolic link is forbidden in Runtime: ${path.relative(resolvedRoot, pathname)}`);
    }
    if (!targetItem.isFile()) {
      throw new Error(`symbolic link target is not an ordinary file: ${path.relative(resolvedRoot, pathname)}`);
    }

    const bytes = await readFile(canonicalTarget);
    const temporary = path.join(path.dirname(pathname), `.${path.basename(pathname)}.materialized-${randomUUID()}`);
    await mkdir(path.dirname(temporary), { recursive: true });
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: targetItem.mode & 0o777 });
      await chmod(temporary, targetItem.mode & 0o777);
      await rm(pathname);
      await rename(temporary, pathname);
    } finally {
      await rm(temporary, { force: true });
    }
    materialized.push(path.relative(resolvedRoot, pathname).split(path.sep).join("/"));
  }
  return materialized;
}

async function main(argv) {
  if (argv.length !== 1) throw new Error("usage: materialize-runtime-symlinks.mjs <runtime-root>");
  const materialized = await materializeSafeFileSymlinks(argv[0]);
  process.stdout.write(`${JSON.stringify({ materialized })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Runtime symlink materialization failed");
    process.exitCode = 1;
  }
}
