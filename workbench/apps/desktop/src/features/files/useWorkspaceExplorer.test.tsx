import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { FileRootDescriptor } from "../../local-backend/contracts";
import { useWorkspaceExplorer } from "./useWorkspaceExplorer";

const taskRoot: FileRootDescriptor = {
  key: "thread:a",
  kind: "taskWorkspace",
  label: "任务文件",
  target: { type: "threadWorkspace", threadId: "a" },
  displayPath: "C:/tasks/a",
};
const projectRoot: FileRootDescriptor = {
  key: "project:p",
  kind: "project",
  label: "项目文件 · Alpha",
  target: { type: "project", projectId: "p" },
  displayPath: "D:/Alpha",
};

describe("useWorkspaceExplorer", () => {
  it("retains browsing memory through a same-account metadata gap and clears it on account change", () => {
    const { result, rerender } = renderHook(
      ({ roots, authorityKey }) => useWorkspaceExplorer({ conversationId: "a", roots, authorityKey }),
      { initialProps: { roots: [taskRoot, projectRoot], authorityKey: "account-a" } },
    );
    act(() => result.current.selectRoot(projectRoot.key));
    const memory = { filter: "report", scrollTop: 150, expanded: new Set(["", "docs"]) };
    result.current.viewStates.set(projectRoot.key, memory);
    rerender({ roots: [], authorityKey: "account-a" });
    rerender({ roots: [taskRoot, projectRoot], authorityKey: "account-a" });
    expect(result.current.activeRootKey).toBe(projectRoot.key);
    expect(result.current.viewStates.get(projectRoot.key)).toBe(memory);
    rerender({ roots: [taskRoot, projectRoot], authorityKey: "account-b" });
    expect(result.current.viewStates.size).toBe(0);
  });
  it("remembers open state and active root independently per conversation", () => {
    const { result, rerender } = renderHook(
      ({ id, roots }: { id: string; roots: FileRootDescriptor[] }) =>
        useWorkspaceExplorer({ conversationId: id, roots }),
      { initialProps: { id: "a", roots: [taskRoot, projectRoot] } },
    );

    act(() => result.current.selectRoot("project:p"));
    act(() => result.current.close());
    rerender({ id: "b", roots: [{ ...taskRoot, key: "thread:b" }] });
    expect(result.current.open).toBe(true);
    rerender({ id: "a", roots: [taskRoot, projectRoot] });
    expect(result.current.open).toBe(false);
    expect(result.current.activeRootKey).toBe("project:p");
  });

  it("falls back to the primary root when the selected secondary disappears", () => {
    const { result, rerender } = renderHook(
      ({ roots }: { roots: FileRootDescriptor[] }) =>
        useWorkspaceExplorer({ conversationId: "a", roots }),
      { initialProps: { roots: [taskRoot, projectRoot] } },
    );
    act(() => result.current.selectRoot(projectRoot.key));
    rerender({ roots: [taskRoot] });
    expect(result.current.activeRootKey).toBe(taskRoot.key);
  });

  it("selects a newly committed primary while preserving ordinary secondary choices", () => {
    const { result, rerender } = renderHook(
      ({ roots }: { roots: FileRootDescriptor[] }) =>
        useWorkspaceExplorer({ conversationId: "a", roots }),
      { initialProps: { roots: [taskRoot, projectRoot] } },
    );

    act(() => result.current.selectRoot(projectRoot.key));
    rerender({ roots: [{ ...taskRoot }, { ...projectRoot }] });
    expect(result.current.activeRootKey).toBe(projectRoot.key);

    act(() => result.current.selectRoot(taskRoot.key));
    rerender({ roots: [{ ...projectRoot }, { ...taskRoot }] });
    expect(result.current.activeRootKey).toBe(projectRoot.key);
  });
});
