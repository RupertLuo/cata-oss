// Boundary: typed renderer access to document bytes. Office files use the Cata editor host.

export function readFileBytes(
  path: string,
): ReturnType<Window["catalystDesktop"]["readFileBytes"]> {
  return window.catalystDesktop.readFileBytes(path);
}

/** Cata Office read-only preview is a packaged host capability; source runs may not carry it. */
export function hasCataOfficeReadOnlyPreview(): boolean {
  return Boolean(window.catalystDesktop?.cataOffice?.readOnlyPreviewV1);
}
