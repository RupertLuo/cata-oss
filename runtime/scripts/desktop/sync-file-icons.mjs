import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "../..");
const appRoot = path.join(repositoryRoot, "apps/catalyst-desktop");
const sourceRoot = path.join(
  appRoot,
  "node_modules/material-icon-theme/icons",
);
const targetRoot = path.join(
  appRoot,
  "src/renderer/assets/file-icons",
);
const manifestPath = path.join(
  appRoot,
  "src/renderer/icons/file-icon-manifest.json",
);

const assets = [
  "audio.svg",
  "file.svg",
  "folder-open.svg",
  "folder.svg",
  "image.svg",
  "json.svg",
  "markdown.svg",
  "pdf.svg",
  "rust.svg",
  "table.svg",
  "typescript.svg",
  "video.svg",
  "word.svg",
];

await mkdir(targetRoot, { recursive: true });
for (const asset of assets) {
  await copyFile(path.join(sourceRoot, asset), path.join(targetRoot, asset));
}

const manifest = {
  source: "material-icon-theme",
  version: "5.36.1",
  license: "MIT",
  repository: "https://github.com/material-extensions/vscode-material-icon-theme",
  assets,
};

await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
