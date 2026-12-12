import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  FileRootDescriptor,
  FileRootTarget,
  FileSearchResource,
  ProjectResource,
} from "../../local-backend/contracts";
import { FileSearchDialog } from "./FileSearchDialog";

afterEach(cleanup);

const project: ProjectResource = {
  id: "project-1",
  name: "Catalyst",
  root: "D:/private/catalyst",
  createdAt: 1,
  updatedAt: 2,
};

const root: FileRootDescriptor = {
  key: `project:${project.id}`,
  kind: "project",
  label: `项目文件 · ${project.name}`,
  target: { type: "project", projectId: project.id },
  displayPath: project.root,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, reject, resolve };
}

describe("FileSearchDialog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces queries and keeps only the latest request results", async () => {
    const oldResult = deferred<FileSearchResource>();
    const newResult = deferred<FileSearchResource>();
    const search = vi.fn((_target: FileRootTarget, query: string) =>
      query === "old" ? oldResult.promise : newResult.promise,
    );
    render(
      <FileSearchDialog
        debounceMs={200}
        onClose={vi.fn()}
        onSearch={search}
        onSelect={vi.fn()}
        open
        root={root}
      />,
    );

    const input = screen.getByRole("combobox", { name: "搜索文件" });
    fireEvent.change(input, { target: { value: "old" } });
    await vi.advanceTimersByTimeAsync(199);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(search).toHaveBeenCalledWith(root.target, "old", 50);

    fireEvent.change(input, { target: { value: "new" } });
    await vi.advanceTimersByTimeAsync(200);
    expect(search).toHaveBeenLastCalledWith(root.target, "new", 50);
    newResult.resolve({
      query: "new",
      matches: [{
        rootKey: `project:${project.id}`,
        relativePath: "src/new.ts",
        name: "new.ts",
        kind: "file",
        score: 10,
        indices: [0, 1, 2],
      }],
    });
    await vi.runAllTimersAsync();
    expect(screen.getByText("src/new.ts")).toBeVisible();

    oldResult.resolve({
      query: "old",
      matches: [{
        rootKey: `project:${project.id}`,
        relativePath: "src/old.ts",
        name: "old.ts",
        kind: "file",
        score: 8,
        indices: [0, 1, 2],
      }],
    });
    await vi.runAllTimersAsync();
    expect(screen.queryByText("src/old.ts")).not.toBeInTheDocument();
    expect(screen.getByText("src/new.ts")).toBeVisible();
  });

  it("highlights match indices and shows only Project-relative paths", async () => {
    vi.useRealTimers();
    const close = vi.fn();
    const select = vi.fn();
    render(
      <FileSearchDialog
        debounceMs={0}
        onClose={close}
        onSearch={vi.fn(async () => ({
          query: "main",
          matches: [{
            rootKey: `project:${project.id}`,
            relativePath: "src/main.ts",
            name: "main.ts",
            kind: "file" as const,
            score: 10,
            indices: [0, 1, 2, 3],
          }, {
            rootKey: `project:${project.id}`,
            relativePath: "src/components",
            name: "components",
            kind: "directory" as const,
            score: 7,
            indices: null,
          }],
        }))}
        onSelect={select}
        open
        root={root}
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
      target: { value: "main" },
    });

    const result = await screen.findByRole("option", { name: /src\/main\.ts/ });
    expect(within(result).getByText("main").tagName).toBe("MARK");
    expect(screen.getByText("src/main.ts")).toBeVisible();
    expect(document.body).not.toHaveTextContent(project.root);
    fireEvent.click(result);
    expect(select).toHaveBeenCalledWith({
      rootKey: `project:${project.id}`,
      relativePath: "src/main.ts",
      name: "main.ts",
      kind: "file",
      score: 10,
      indices: [0, 1, 2, 3],
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("interprets highlight indices as Unicode scalar positions", async () => {
    vi.useRealTimers();
    render(
      <FileSearchDialog
        debounceMs={0}
        onClose={vi.fn()}
        onSearch={vi.fn(async () => ({
          query: "emoji",
          matches: [{
            rootKey: `project:${project.id}`,
            relativePath: "src/a😀b.ts",
            name: "a😀b.ts",
            kind: "file" as const,
            score: 10,
            indices: [1],
          }],
        }))}
        onSelect={vi.fn()}
        open
        root={root}
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
      target: { value: "emoji" },
    });

    const result = await screen.findByRole("option", { name: /a😀b\.ts/ });
    expect(within(result).getByText("😀").tagName).toBe("MARK");
  });

  it("restores focus on Escape and reports loading, empty, and error states", async () => {
    vi.useRealTimers();
    const trigger = document.createElement("button");
    trigger.textContent = "open";
    document.body.append(trigger);
    trigger.focus();
    const pending = deferred<FileSearchResource>();
    const close = vi.fn();
    const view = render(
      <FileSearchDialog
        debounceMs={0}
        onClose={close}
        onSearch={vi.fn(() => pending.promise)}
        onSelect={vi.fn()}
        open
        root={root}
      />,
    );
    const input = screen.getByRole("combobox", { name: "搜索文件" });
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.change(input, { target: { value: "none" } });
    expect(await screen.findByRole("status")).toHaveTextContent("正在搜索");
    pending.resolve({ query: "none", matches: [] });
    expect(await screen.findByText("未找到匹配文件")).toBeVisible();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(trigger).toHaveFocus();

    view.rerender(
      <FileSearchDialog
        debounceMs={0}
        onClose={close}
        onSearch={vi.fn(async () => { throw new Error("offline"); })}
        onSelect={vi.fn()}
        open
        root={root}
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), {
      target: { value: "fail" },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("无法搜索文件");
    trigger.remove();
  });

  it("selects the highlighted async result with ArrowDown and Enter", async () => {
    vi.useRealTimers();
    const close = vi.fn();
    const select = vi.fn();
    const match = {
      rootKey: `project:${project.id}`,
      relativePath: "docs/guide.md",
      name: "guide.md",
      kind: "file" as const,
      score: 9,
      indices: [0, 1],
    };
    render(
      <FileSearchDialog
        debounceMs={0}
        onClose={close}
        onSearch={vi.fn(async () => ({ query: "guide", matches: [match] }))}
        onSelect={select}
        open
        root={root}
      />,
    );

    const input = screen.getByRole("combobox", { name: "搜索文件" });
    fireEvent.change(input, { target: { value: "guide" } });
    await screen.findByRole("option", { name: /docs\/guide\.md/ });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(select).toHaveBeenCalledWith(match);
    expect(close).toHaveBeenCalledOnce();
  });
});
