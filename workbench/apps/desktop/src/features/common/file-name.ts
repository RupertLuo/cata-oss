// Boundary: filename parsing shared by preview, evidence and artifacts. Neutral on purpose so
// evidence does not have to depend on the preview surface that renders it.

export function fileExtension(name: string): string {
  const match = String(name || "")
    .toLowerCase()
    .match(/\.([a-z0-9]+)$/);
  return match ? match[1] : "";
}
