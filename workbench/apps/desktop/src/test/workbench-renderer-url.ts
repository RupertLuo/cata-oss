export type WorkbenchRendererKind = "dev" | "packaged";

const PACKAGED_RENDERER_PATHS = [
  "/Resources/app.asar/dist/index.html",
  "/resources/app.asar/dist/index.html",
] as const;

export function workbenchRendererKind(url: string): WorkbenchRendererKind | null {
  if (url === "http://127.0.0.1:1420/") return "dev";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "file:"
      && PACKAGED_RENDERER_PATHS.some((path) => parsed.pathname.endsWith(path))
      ? "packaged"
      : null;
  } catch {
    return null;
  }
}
