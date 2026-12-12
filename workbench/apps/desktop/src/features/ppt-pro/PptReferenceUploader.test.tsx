// Core regression: shared attachment uploader paste and text behavior. DOM/mock callbacks
// are owned here; does not prove native clipboard delivery or backend format admission.
// Run: pnpm --dir apps/desktop exec vitest run src/features/ppt-pro/PptReferenceUploader.test.tsx
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PptReferenceUploader } from "./PptReferenceUploader";

afterEach(cleanup);

it("routes pasted item files through the same importer as drops", () => {
  const onDropFiles = vi.fn();
  render(<PptReferenceUploader files={[]} onPick={vi.fn()} onRemove={vi.fn()} onDropFiles={onDropFiles} />);
  const files = [new File(["pdf"], "资料.pdf"), new File(["zip"], "参考.zip")];
  const button = screen.getByRole("button", { name: "上传参考资料" });
  const paste = createEvent.paste(button, { clipboardData: {
    files: [], items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
  } });
  fireEvent(button, paste);
  expect(paste.defaultPrevented).toBe(true);
  expect(onDropFiles).toHaveBeenCalledExactlyOnceWith(files);
});

it("leaves text paste alone", () => {
  const onDropFiles = vi.fn();
  render(<PptReferenceUploader files={[]} onPick={vi.fn()} onRemove={vi.fn()} onDropFiles={onDropFiles} />);
  const button = screen.getByRole("button", { name: "上传参考资料" });
  const paste = createEvent.paste(button, { clipboardData: { files: [], items: [{ kind: "string" }] } });
  fireEvent(button, paste);
  expect(paste.defaultPrevented).toBe(false);
  expect(onDropFiles).not.toHaveBeenCalled();
});
