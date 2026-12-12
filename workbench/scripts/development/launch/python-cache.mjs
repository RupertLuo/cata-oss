import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
} from "node:fs";
import path from "node:path";

export function quarantinePythonBytecodeCaches(sourceRoot, quarantineRoot) {
  const generated = [];

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") generated.push(candidate);
        else visit(candidate);
      } else if (entry.isFile() && entry.name.endsWith(".pyc")) {
        generated.push(candidate);
      }
    }
  }

  visit(sourceRoot);
  if (generated.length === 0) {
    return { count: 0, quarantineDirectory: null };
  }

  mkdirSync(quarantineRoot, { recursive: true });
  const quarantineDirectory = mkdtempSync(
    path.join(quarantineRoot, "catalyst-skill-python-cache-"),
  );
  for (const source of generated) {
    const destination = path.join(
      quarantineDirectory,
      path.relative(sourceRoot, source),
    );
    mkdirSync(path.dirname(destination), { recursive: true });
    renameSync(source, destination);
  }
  return { count: generated.length, quarantineDirectory };
}
