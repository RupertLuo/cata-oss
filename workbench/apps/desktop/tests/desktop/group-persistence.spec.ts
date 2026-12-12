import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test } from "../support/desktop-fixture";

test("nested groups and placements survive Local Backend and desktop frontend restart", async ({ page, localBackend, workspace }) => {
  const suffix = `${Date.now()}`;
  const projectId = `group-e2e-project-${suffix}`;
  const projectName = `Group E2E ${suffix}`;
  const projectRoot = resolve(workspace, "target", `group-e2e-${suffix}`);
  const titles = [`Root ${suffix}`, `Child ${suffix}`, `Grandchild ${suffix}`];
  const threadName = `Group conversation ${suffix}`;
  let threadId: string | undefined;
  let rootGroupId: string | undefined;

  try {
    await mkdir(projectRoot, { recursive: true });
    await localBackend.post("/v1/projects", {
      id: projectId,
      name: projectName,
      root: projectRoot,
    });
    await page.reload();
    const project = page.getByRole("group", { name: projectName });
    await expect(project).toBeVisible();

    await project.getByRole("button", { name: `在 ${projectName} 中新建根分组` }).click();
    await page.getByRole("textbox", { name: "分组名称" }).fill(titles[0]);
    await page.getByRole("button", { name: "创建分组" }).click();
    await expect(project.getByText(titles[0])).toBeVisible();

    await project.getByRole("button", { name: `${titles[0]} 的分组操作` }).click();
    await page.getByRole("menuitem", { name: "新建子分组" }).click();
    await page.getByRole("textbox", { name: "分组名称" }).fill(titles[1]);
    await page.getByRole("button", { name: "创建分组" }).click();
    await expect(project.getByText(titles[1])).toBeVisible();

    await project.getByRole("button", { name: `${titles[1]} 的分组操作` }).click();
    await page.getByRole("menuitem", { name: "新建子分组" }).click();
    await page.getByRole("textbox", { name: "分组名称" }).fill(titles[2]);
    await page.getByRole("button", { name: "创建分组" }).click();
    await expect(project.getByText(titles[2])).toBeVisible();

    const taskList = await localBackend.get<{
      data: Array<{ id: string; parentTaskId: string | null; title: string }>;
    }>(`/v1/projects/${encodeURIComponent(projectId)}/tasks`);
    const root = taskList.data.find((task) => task.title === titles[0]);
    const child = taskList.data.find((task) => task.title === titles[1]);
    const grandchild = taskList.data.find((task) => task.title === titles[2]);
    expect(root).toBeDefined();
    expect(child?.parentTaskId).toBe(root?.id);
    expect(grandchild?.parentTaskId).toBe(child?.id);
    rootGroupId = root!.id;

    const thread = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: projectRoot,
      ephemeral: false,
    });
    threadId = thread.id;
    await localBackend.post(`/v1/threads/${encodeURIComponent(thread.id)}/name`, {
      name: threadName,
    });
    const placement = await localBackend.get<{ revision: number }>(
      `/v1/threads/${encodeURIComponent(thread.id)}/placement`,
    );
    const moved = await localBackend.post<{ revision: number; target: { type: string; projectId?: string } }>(`/v1/threads/${encodeURIComponent(thread.id)}/placement`, {
      target: { type: "projectRoot", projectId },
      expectedRevision: placement.revision,
    });
    expect(moved.target).toEqual({ type: "projectRoot", projectId });
    const immediate = await localBackend.get<{ revision: number; target: { type: string; projectId?: string } }>(
      `/v1/threads/${encodeURIComponent(thread.id)}/placement`,
    );
    expect(immediate).toMatchObject({ revision: moved.revision, target: moved.target });
    await page.reload();

    const afterReload = await localBackend.get<{ revision: number; target: { type: string; projectId?: string } }>(
      `/v1/threads/${encodeURIComponent(thread.id)}/placement`,
    );
    expect(afterReload).toMatchObject({ revision: moved.revision, target: moved.target });

    const reloadedProject = page.getByRole("group", { name: projectName });
    const newConversation = reloadedProject.getByRole("button", {
      name: threadName,
      exact: true,
    });
    await expect(newConversation).toBeVisible();
    await reloadedProject.getByRole("treeitem", { name: threadName }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: `移动到 ${titles[2]}` }).click();
    await expect.poll(async () => {
      const current = await localBackend.get<{ target: { type: string; taskId?: string } }>(
        `/v1/threads/${encodeURIComponent(thread.id)}/placement`,
      );
      return current.target.taskId;
    }).toBe(grandchild!.id);

    await page.evaluate(async () => {
      await window.catalystDesktop.shutdownLocalBackend();
    });
    await page.reload();

    const restoredProject = page.getByRole("group", { name: projectName });
    await expect(restoredProject.getByText(titles[0], { exact: true })).toBeVisible();
    await expect(restoredProject.getByText(titles[1], { exact: true })).toBeVisible();
    await expect(restoredProject.getByText(titles[2], { exact: true })).toBeVisible();
    await expect(restoredProject.getByRole("button", {
      name: threadName,
      exact: true,
    })).toBeVisible();

    const restored = await localBackend.get<{ target: { type: string; projectId?: string; taskId?: string } }>(
      `/v1/threads/${encodeURIComponent(thread.id)}/placement`,
    );
    expect(restored.target).toEqual({
      type: "task",
      projectId,
      taskId: grandchild!.id,
    });
  } finally {
    if (threadId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`).catch(() => undefined);
    }
    if (rootGroupId) {
      await localBackend.post(`/v1/tasks/${encodeURIComponent(rootGroupId)}/archive`, {
        strategy: "archiveSubtree",
      }).catch(() => undefined);
    }
    await localBackend.delete(`/v1/projects/${encodeURIComponent(projectId)}`).catch(() => undefined);
    await rm(projectRoot, { recursive: true, force: true });
  }
});
