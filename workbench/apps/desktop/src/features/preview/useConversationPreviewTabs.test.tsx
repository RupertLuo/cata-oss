// Boundary: conversation-scoped preview tab state and stable workspace identities.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { FilePreviewTarget } from "./preview-format";
import { useConversationPreviewTabs } from "./useConversationPreviewTabs";

afterEach(cleanup);

describe("useConversationPreviewTabs", () => {
  it("deduplicates workspace files and restores tabs per conversation", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useConversationPreviewTabs(id),
      { initialProps: { id: "thread-a" } },
    );
    act(() => result.current.open(workspaceTarget("thread:a", "report.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "report.md")));
    expect(result.current.tabs).toHaveLength(1);
    act(() => result.current.setScrollTop(result.current.tabs[0].key, 240));

    act(() => rerender({ id: "thread-b" }));
    expect(result.current.tabs).toEqual([]);
    act(() => result.current.open(workspaceTarget("thread:b", "other.md")));

    act(() => rerender({ id: "thread-a" }));
    expect(result.current.tabs[0].scrollTop).toBe(240);
    expect(result.current.activeKey).toBe(result.current.tabs[0].key);
  });

  it("retargets rename and closes delete without touching other tabs", () => {
    const { result } = renderHook(() => useConversationPreviewTabs("thread-a"));
    act(() => result.current.open(workspaceTarget("thread:a", "old.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "keep.md")));
    act(() => result.current.open(workspaceTarget("project:p", "old.md")));

    act(() => result.current.renameWorkspaceFile(
      "thread:a",
      "old.md",
      "new.md",
    ));
    expect(result.current.tabs.map((tab) => tab.target.relativePath)).toEqual([
      "new.md",
      "keep.md",
      "old.md",
    ]);

    act(() => result.current.removeWorkspaceFile("thread:a", "new.md"));
    expect(result.current.tabs.map((tab) => [
      tab.target.rootKey,
      tab.target.relativePath,
    ])).toEqual([
      ["thread:a", "keep.md"],
      ["project:p", "old.md"],
    ]);
  });

  it("follows a renamed directory and closes tabs under a deleted one", () => {
    const { result } = renderHook(() => useConversationPreviewTabs("thread-a"));
    act(() => result.current.open(workspaceTarget("thread:a", "sources/report.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "sources/notes/raw.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "sources-archive/kept.md")));

    act(() => result.current.renameWorkspaceFile("thread:a", "sources", "refs"));
    expect(result.current.tabs.map((tab) => tab.target.relativePath)).toEqual([
      "refs/report.md",
      "refs/notes/raw.md",
      "sources-archive/kept.md",
    ]);
    expect(result.current.tabs[0].target.path).toBe(
      "C:/roots/thread-a/refs/report.md",
    );

    act(() => result.current.removeWorkspaceFile("thread:a", "refs"));
    expect(result.current.tabs.map((tab) => tab.target.relativePath)).toEqual([
      "sources-archive/kept.md",
    ]);
  });

  it("selects the previous neighbor when closing the active tab", () => {
    const { result } = renderHook(() => useConversationPreviewTabs("thread-a"));
    act(() => result.current.open(workspaceTarget("thread:a", "one.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "two.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "three.md")));

    act(() => result.current.close(result.current.tabs[1].key));
    expect(result.current.activeKey).toBe(result.current.tabs[1].key);
    act(() => result.current.close(result.current.activeKey!));
    expect(result.current.tabs.map((tab) => tab.target.relativePath)).toEqual([
      "one.md",
    ]);
    expect(result.current.activeKey).toBe(result.current.tabs[0].key);
  });

  it("supports close others and close all without owning panel mode", () => {
    const { result } = renderHook(() => useConversationPreviewTabs("thread-a"));
    act(() => result.current.open(workspaceTarget("thread:a", "one.md")));
    act(() => result.current.open(workspaceTarget("thread:a", "two.md")));
    const keep = result.current.tabs[0].key;
    act(() => result.current.closeOthers(keep));
    expect(result.current.tabs.map((tab) => tab.key)).toEqual([keep]);
    expect(result.current).not.toHaveProperty("mode");
    act(() => result.current.closeAll());
    expect(result.current.tabs).toEqual([]);
    expect(result.current.activeKey).toBeNull();
  });
});

function workspaceTarget(rootKey: string, relativePath: string): FilePreviewTarget {
  const root = {
    key: rootKey,
    kind: rootKey.startsWith("thread:") ? "taskWorkspace" as const : "project" as const,
    label: rootKey,
    target: rootKey.startsWith("thread:")
      ? { type: "threadWorkspace" as const, threadId: rootKey.slice(7) }
      : { type: "project" as const, projectId: rootKey.slice(8) },
    displayPath: `C:/roots/${rootKey.replace(":", "-")}`,
  };
  return {
    path: `${root.displayPath}/${relativePath}`,
    name: relativePath.split("/").at(-1) ?? relativePath,
    root,
    rootKey,
    relativePath,
  };
}

it.each(["pdf", "xlsx", "docx", "pptx", "csv", "txt", "md"])("reuses the %s source tab across anchors and captures, reloading only changed content", extension => {
  const { result } = renderHook(() => useConversationPreviewTabs("source-task"));
  const first: FilePreviewTarget = { path: `/capture/first/source.${extension}`, name: `source.${extension}`, evidence: { sourcePath: `sources/source.${extension}`, title: "First", digest: "a".repeat(64), page: 1 } };
  act(() => result.current.open(first));
  const key = result.current.activeKey!;
  act(() => result.current.setScrollTop(key, 320));
  act(() => result.current.open({ ...first, path: `/capture/second/source.${extension}`, evidence: { ...first.evidence!, title: "Second", page: 2 } }));
  expect(result.current.tabs).toHaveLength(1);
  expect(result.current.activeTab?.target.path).toBe(first.path);
  expect(result.current.activeTab?.target.evidence?.page).toBe(2);
  expect(result.current.activeTab?.scrollTop).toBe(320);
  act(() => result.current.open({ ...first, path: `/capture/changed/source.${extension}`, evidence: { ...first.evidence!, digest: "b".repeat(64) } }));
  expect(result.current.tabs).toHaveLength(1);
  expect(result.current.activeKey).toBe(key);
  expect(result.current.activeTab?.target.path).toContain("/changed/");
});
