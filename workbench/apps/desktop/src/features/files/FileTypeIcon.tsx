import androidIcon from "material-icon-theme/icons/android.svg";
import audioIcon from "material-icon-theme/icons/audio.svg";
import consoleIcon from "material-icon-theme/icons/console.svg";
import cssIcon from "material-icon-theme/icons/css.svg";
import databaseIcon from "material-icon-theme/icons/database.svg";
import discIcon from "material-icon-theme/icons/disc.svg";
import dockerIcon from "material-icon-theme/icons/docker.svg";
import documentIcon from "material-icon-theme/icons/document.svg";
import fileIcon from "material-icon-theme/icons/file.svg";
import folderOpenIcon from "material-icon-theme/icons/folder-open.svg";
import folderIcon from "material-icon-theme/icons/folder.svg";
import htmlIcon from "material-icon-theme/icons/html.svg";
import imageIcon from "material-icon-theme/icons/image.svg";
import javascriptIcon from "material-icon-theme/icons/javascript.svg";
import jsonIcon from "material-icon-theme/icons/json.svg";
import markdownIcon from "material-icon-theme/icons/markdown.svg";
import pdfIcon from "material-icon-theme/icons/pdf.svg";
import powerpointIcon from "material-icon-theme/icons/powerpoint.svg";
import pythonIcon from "material-icon-theme/icons/python.svg";
import rustIcon from "material-icon-theme/icons/rust.svg";
import tableIcon from "material-icon-theme/icons/table.svg";
import typescriptIcon from "material-icon-theme/icons/typescript.svg";
import videoIcon from "material-icon-theme/icons/video.svg";
import wordIcon from "material-icon-theme/icons/word.svg";
import xmlIcon from "material-icon-theme/icons/xml.svg";
import yamlIcon from "material-icon-theme/icons/yaml.svg";
import zipIcon from "material-icon-theme/icons/zip.svg";

import type { FileEntryKind } from "../../local-backend/contracts";

const iconUrls = {
  android: androidIcon,
  audio: audioIcon,
  console: consoleIcon,
  css: cssIcon,
  database: databaseIcon,
  disc: discIcon,
  docker: dockerIcon,
  document: documentIcon,
  file: fileIcon,
  folder: folderIcon,
  "folder-open": folderOpenIcon,
  html: htmlIcon,
  image: imageIcon,
  javascript: javascriptIcon,
  json: jsonIcon,
  markdown: markdownIcon,
  pdf: pdfIcon,
  powerpoint: powerpointIcon,
  python: pythonIcon,
  rust: rustIcon,
  table: tableIcon,
  typescript: typescriptIcon,
  video: videoIcon,
  word: wordIcon,
  xml: xmlIcon,
  yaml: yamlIcon,
  zip: zipIcon,
} as const;

type FileIconName = keyof typeof iconUrls;

const extensionIcons: Record<string, FileIconName> = {
  "7z": "zip",
  aac: "audio",
  apk: "android",
  avi: "video",
  bash: "console",
  bmp: "image",
  bz2: "zip",
  cjs: "javascript",
  css: "css",
  csv: "table",
  db: "database",
  dmg: "disc",
  doc: "word",
  docx: "word",
  flac: "audio",
  gif: "image",
  gz: "zip",
  htm: "html",
  html: "html",
  jpeg: "image",
  jpg: "image",
  js: "javascript",
  json: "json",
  jsonl: "json",
  jsx: "javascript",
  less: "css",
  md: "markdown",
  mjs: "javascript",
  mkv: "video",
  mov: "video",
  mp3: "audio",
  mp4: "video",
  pdf: "pdf",
  png: "image",
  ppt: "powerpoint",
  pptx: "powerpoint",
  py: "python",
  rar: "zip",
  rs: "rust",
  sass: "css",
  scss: "css",
  sh: "console",
  sqlite: "database",
  svg: "image",
  tar: "zip",
  ts: "typescript",
  tsx: "typescript",
  wav: "audio",
  webm: "video",
  webp: "image",
  xls: "table",
  xlsx: "table",
  xml: "xml",
  xz: "zip",
  yaml: "yaml",
  yml: "yaml",
  zip: "zip",
  zsh: "console",
};

export function FileTypeIcon({
  expanded = false,
  kind,
  name,
}: {
  expanded?: boolean;
  kind: FileEntryKind;
  name: string;
}) {
  const icon = fileIconName(name, kind, expanded);
  return (
    <img
      alt=""
      aria-hidden="true"
      className="file-type-icon"
      data-file-icon={icon}
      draggable={false}
      src={iconUrls[icon]}
    />
  );
}

export function fileIconName(
  name: string,
  kind: FileEntryKind,
  expanded: boolean,
): FileIconName {
  if (kind === "directory") return expanded ? "folder-open" : "folder";
  const lowerName = name.toLowerCase();
  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) return "docker";
  const extension = lowerName.includes(".") ? lowerName.split(".").at(-1) ?? "" : "";
  if (extensionIcons[extension]) return extensionIcons[extension];
  if (["license", "readme", "changelog", "authors"].includes(lowerName)) return "document";
  return "file";
}
