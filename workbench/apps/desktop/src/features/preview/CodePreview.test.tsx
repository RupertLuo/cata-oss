import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const monaco = vi.hoisted(() => ({
  create: vi.fn(() => ({ dispose: vi.fn() })),
  setTheme: vi.fn(),
}));
const WorkerStub = vi.hoisted(() => class WorkerStub {});

vi.mock("monaco-editor", () => ({
  editor: {
    create: monaco.create,
    setTheme: monaco.setTheme,
  },
}));
vi.mock("monaco-editor/editor/editor.worker.js?worker", () => ({
  default: WorkerStub,
}));
vi.mock("monaco-editor/language/css/css.worker.js?worker", () => ({
  default: WorkerStub,
}));
vi.mock("monaco-editor/language/html/html.worker.js?worker", () => ({
  default: WorkerStub,
}));
vi.mock("monaco-editor/language/json/json.worker.js?worker", () => ({
  default: WorkerStub,
}));
vi.mock("monaco-editor/language/typescript/ts.worker.js?worker", () => ({
  default: WorkerStub,
}));

import { CodePreview } from "./CodePreview";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CodePreview", () => {
  it("mounts Monaco as a read-only source editor with native line and minimap UI", async () => {
    const view = render(<CodePreview code={'print("hi")'} name="build.py" />);

    expect(screen.getByLabelText("build.py 代码")).toBeVisible();
    await waitFor(() =>
      expect(monaco.create).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({
          language: "python",
          lineHeight: 22,
          minimap: expect.objectContaining({ enabled: true }),
          readOnly: true,
          value: 'print("hi")',
        }),
      ),
    );
    expect(view.container.querySelector(".document-preview-code")).toHaveClass(
      "is-ready",
    );
  });
});
