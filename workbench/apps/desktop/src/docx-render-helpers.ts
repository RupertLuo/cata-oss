export type DocxPageSize = { height: number; width: number };

export function measureRenderedPages(
  pages: ArrayLike<Pick<HTMLElement, "getBoundingClientRect">>,
): {
  pageCount: number;
  pageHeight: number;
  pageWidth: number;
  pages: DocxPageSize[];
} {
  const pageSizes = Array.from(pages, (page) => {
    const bounds = page.getBoundingClientRect();
    return { height: bounds.height, width: bounds.width };
  });
  if (pageSizes.length === 0) throw new Error("docx-preview produced no pages.");
  if (pageSizes.some(({ height, width }) => !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0)) {
    throw new Error("DOCX page geometry is empty.");
  }
  return {
    pageCount: pageSizes.length,
    pageHeight: Math.max(...pageSizes.map(({ height }) => height)),
    pageWidth: Math.max(...pageSizes.map(({ width }) => width)),
    pages: pageSizes,
  };
}

export async function waitForRenderedImages(container: ParentNode): Promise<void> {
  const images = Array.from(container.querySelectorAll("img"));
  await Promise.all(images.map(async (image) => {
    if (typeof image.decode === "function") {
      await image.decode();
      return;
    }
    if (image.complete) {
      if (image.naturalWidth <= 0) throw new Error("DOCX embedded image failed to load.");
      return;
    }
    await new Promise<void>((resolve, reject) => {
      image.addEventListener("load", () => resolve(), { once: true });
      image.addEventListener("error", () => reject(new Error("DOCX embedded image failed to load.")), { once: true });
    });
  }));
}
