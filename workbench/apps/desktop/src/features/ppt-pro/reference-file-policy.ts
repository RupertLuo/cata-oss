// Boundary: PPT Pro Renderer reference-file policy; contains presentation validation only and
// never reads host files or calls Local Backend.

const SUPPORTED_REFERENCE_EXTENSIONS = new Set([
  "csv", "tsv",
  "doc", "docx", "htm", "html", "jpeg", "jpg", "md", "pdf", "png",
  "ppt", "pptx", "webp", "xls", "xlsx", "zip",
]);

export const PPT_PRO_REFERENCE_FORMATS_LABEL =
  "PDF、PPT/PPTX、DOC/DOCX、XLS/XLSX、CSV/TSV 表格、HTML/HTM、Markdown、ZIP 与 PNG/JPG/JPEG/WebP 图片";

export function isSupportedPptProReferenceName(name: string): boolean {
  return SUPPORTED_REFERENCE_EXTENSIONS.has(referenceExtension(name));
}

export function unsupportedPptProReferenceMessage(
  files: ReadonlyArray<{ name: string }>,
): string | null {
  const extensions = Array.from(new Set(
    files
      .filter((file) => !isSupportedPptProReferenceName(file.name))
      .map((file) => referenceExtension(file.name))
      .map((extension) => extension ? `.${extension}` : "无扩展名文件"),
  ));
  if (extensions.length === 0) return null;
  return `不支持 ${extensions.join("、")} 格式。支持 ${PPT_PRO_REFERENCE_FORMATS_LABEL}。`;
}

function referenceExtension(name: string): string {
  const separator = name.lastIndexOf(".");
  return separator > 0 && separator < name.length - 1
    ? name.slice(separator + 1).toLowerCase()
    : "";
}
