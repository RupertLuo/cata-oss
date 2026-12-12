// Boundary: Desktop lifecycle E2E; verifies native Thread mutations and their Renderer projections.

import { resolve } from "node:path";

import { expect, test } from "../support/desktop-fixture";

test("rename, pin, archive, and restore use the native thread lifecycle", async ({ page, localBackend, workspace }) => {
  const suffix = `${Date.now()}`;
  const initialName = `Thread lifecycle ${suffix}`;
  const renamed = `Renamed lifecycle ${suffix}`;
  let threadId: string | undefined;
  let forkId: string | undefined;

  try {
    const thread = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: resolve(workspace),
      ephemeral: false,
    });
    threadId = thread.id;
    await localBackend.post(`/v1/threads/${encodeURIComponent(thread.id)}/name`, {
      name: initialName,
    });
    await page.reload();

    await expect(page.getByRole("button", { name: initialName, exact: true })).toBeVisible();
    await page.getByRole("treeitem", { name: initialName }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: "重命名" }).click();
    const input = page.getByRole("textbox", { name: "对话名称" });
    await input.fill(renamed);
    await input.press("Enter");
    await expect(page.getByRole("treeitem", { name: renamed, exact: true })).toBeVisible();

    await page.getByRole("treeitem", { name: renamed }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: "固定" }).click();
    await expect.poll(async () => {
      const response = await localBackend.post<{ data: Array<{ pinned: boolean }> }>("/v1/thread-metadata/list", {
        threadIds: [thread.id],
      });
      return response.data[0]?.pinned;
    }).toBe(true);

    await page.evaluate(async () => {
      await window.catalystDesktop.shutdownLocalBackend();
    });
    await page.reload();
    await expect(page.getByRole("button", { name: renamed, exact: true })).toBeVisible();
    const persistedMetadata = await localBackend.post<{ data: Array<{ pinned: boolean }> }>("/v1/thread-metadata/list", {
      threadIds: [thread.id],
    });
    expect(persistedMetadata.data[0]?.pinned).toBe(true);

    await page.getByRole("button", { name: renamed, exact: true }).click();
    await expect(page.locator(".thread-row.active")).toContainText(renamed);
    await page.getByRole("treeitem", { name: renamed }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: "归档" }).click();
    await page.getByRole("dialog", { name: `归档 ${renamed}` }).getByRole("button", {
      name: "确认归档",
    }).click();
    await expect(page.getByRole("treeitem", { name: renamed, exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "新建任务欢迎页" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "发送消息" })).toBeEnabled();
    await expect(page.locator(".thread-row.active")).toHaveCount(0);

    await page.getByRole("button", { name: "已归档" }).click();
    await expect(page.getByRole("treeitem", { name: renamed, exact: true })).toBeVisible();
    await page.getByRole("treeitem", { name: renamed }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: "恢复" }).click();
    await expect(page.getByRole("treeitem", { name: renamed, exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "返回对话" }).click();
    await expect(page.getByRole("button", { name: renamed, exact: true })).toBeVisible();

    const beforeFork = await localBackend.get<{
      data: Array<{ id: string }>;
    }>("/v1/threads?limit=100");
    const beforeIds = new Set(beforeFork.data.map((candidate) => candidate.id));
    await page.getByRole("treeitem", { name: renamed }).getByRole("button", {
      name: "对话操作",
    }).click();
    await page.getByRole("menuitem", { name: "创建副本" }).click();
    await expect.poll(async () => {
      const afterFork = await localBackend.get<{
        data: Array<{ id: string }>;
      }>("/v1/threads?limit=100");
      forkId = afterFork.data.find((candidate) => !beforeIds.has(candidate.id))?.id;
      return forkId;
    }).toBeTruthy();
    expect(forkId).not.toBe(thread.id);

    const activeRow = page.locator(".thread-row.active");
    await expect(activeRow).toBeVisible();
  } finally {
    if (forkId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(forkId)}`)
        .catch(() => undefined);
    }
    if (threadId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`)
        .catch(() => undefined);
    }
  }
});
