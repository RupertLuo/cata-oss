import { describe, expect, it, vi } from "vitest";

import { measureRenderedPages, waitForRenderedImages } from "./docx-render-helpers";

describe("DOCX terminal render helpers", () => {
  it("measures every page in a mixed portrait and landscape document", () => {
    const pages = [
      { getBoundingClientRect: () => ({ height: 792, width: 612 }) },
      { getBoundingClientRect: () => ({ height: 612, width: 792 }) },
    ] as Array<Pick<HTMLElement, "getBoundingClientRect">>;

    expect(measureRenderedPages(pages)).toEqual({
      pageCount: 2,
      pageHeight: 792,
      pageWidth: 792,
      pages: [
        { height: 792, width: 612 },
        { height: 612, width: 792 },
      ],
    });
  });

  it("waits for every embedded image decode before the render is ready", async () => {
    const first = { decode: vi.fn().mockResolvedValue(undefined) };
    const second = { decode: vi.fn().mockResolvedValue(undefined) };
    const container = {
      querySelectorAll: () => [first, second],
    } as unknown as ParentNode;

    await waitForRenderedImages(container);

    expect(first.decode).toHaveBeenCalledOnce();
    expect(second.decode).toHaveBeenCalledOnce();
  });
});
