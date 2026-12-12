// Boundary: PPT Pro on-demand template preview lifecycle tests.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PptProTemplate } from "../../local-backend/ppt-pro/contracts";
import { PptTemplatePicker } from "./PptTemplatePicker";

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

const template = (id: string): PptProTemplate => ({
  id,
  kind: "personal",
  displayName: id,
  sourceSha256: "a".repeat(64),
  sizeBytes: 42,
  status: "ready",
  availableRoles: ["cover", "body"],
});

describe("PptTemplatePicker previews", () => {
  const createObjectURL = vi.fn<(blob: Blob) => string>();
  const revokeObjectURL = vi.fn<(url: string) => void>();

  beforeEach(() => {
    let sequence = 0;
    createObjectURL.mockImplementation(() => `blob:preview-${++sequence}`);
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    restoreUrlMethod("createObjectURL", originalCreateObjectURL);
    restoreUrlMethod("revokeObjectURL", originalRevokeObjectURL);
  });

  it("rejects stale preview results and revokes every created object URL", async () => {
    const first = deferred<Blob>();
    const second = deferred<Blob>();
    const loadPreview = vi.fn((id: string) => id === "personal-a" ? first.promise : second.promise);
    const { rerender, unmount } = renderPicker([template("personal-a")], loadPreview);

    rerender(picker([template("personal-b")], loadPreview));
    await act(async () => {
      first.resolve(svgBlob());
      second.resolve(svgBlob());
      await Promise.all([first.promise, second.promise]);
    });

    expect(screen.getByRole("button", { name: "personal-b" }).querySelector("img"))
      .toHaveAttribute("src", "blob:preview-2");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-2");
  });

  it("keeps a ready template usable when its preview is unavailable", async () => {
    renderPicker([template("personal-a")], async () => {
      throw new Error("preview unavailable");
    });
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByRole("button", { name: "personal-a" })).toBeEnabled();
    expect(document.querySelector(".ppt-pro-personal-template-mark")).toBeVisible();
    expect(document.querySelector("img")).not.toBeInTheDocument();
  });
});

function renderPicker(
  templates: PptProTemplate[],
  loadPreview: (templateId: string) => Promise<Blob>,
) {
  return render(picker(templates, loadPreview));
}

function picker(
  templates: PptProTemplate[],
  loadPreview: (templateId: string) => Promise<Blob>,
) {
  return (
    <PptTemplatePicker
      onLoadPreview={loadPreview}
      onSelect={vi.fn()}
      selection={{ type: "smartDesign", surface: "auto" }}
      templates={templates}
    />
  );
}

function svgBlob(): Blob {
  return new Blob(["<svg></svg>"], { type: "image/svg+xml" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function restoreUrlMethod(
  name: "createObjectURL" | "revokeObjectURL",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(URL, name, descriptor);
  } else {
    delete (URL as unknown as Record<string, unknown>)[name];
  }
}
