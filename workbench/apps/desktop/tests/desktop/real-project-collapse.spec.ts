import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test } from "../support/desktop-fixture";
const settingsKey = "catalyst.project-navigation.settings.v1";

test("project collapse keyboard state survives reload without coupling create controls", async ({ page, localBackend, workspace }, testInfo) => {
  await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();

  const suffix = `${Date.now()}-${testInfo.workerIndex}`;
  const projectId = `collapse-e2e-${suffix}`;
  const projectName = `Collapse E2E ${suffix}`;
  const threadName = `Collapse loose ${suffix}`;
  const projectRoot = resolve(workspace, "target", `collapse-e2e-${suffix}`);
  let projectCreated = false;
  let threadId: string | undefined;

  try {
    await mkdir(projectRoot, { recursive: true });
    await page.evaluate((key) => localStorage.removeItem(key), settingsKey);
    await localBackend.post("/v1/projects", {
      id: projectId,
      name: projectName,
      root: projectRoot,
    });
    projectCreated = true;
    const thread = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: projectRoot,
      ephemeral: false,
    });
    threadId = thread.id;
    await localBackend.post(`/v1/threads/${encodeURIComponent(thread.id)}/name`, {
      name: threadName,
    });

    await page.reload();
    await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
    await expect(page.getByRole("button", { name: `收起项目 ${projectName}` })).toBeVisible();
    await expect(page.getByRole("button", { name: threadName, exact: true })).toBeVisible();

    const projects = page.getByRole("button", { name: "收起 projects" });
    await projects.click();
    await expect(page.getByRole("button", { name: "展开 projects" }))
      .toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "展开 projects" }).press("Enter");
    await expect(page.getByRole("button", { name: "收起 projects" }))
      .toHaveAttribute("aria-expanded", "true");

    await page.getByRole("button", { name: `收起项目 ${projectName}` }).press("Space");
    await expect(page.getByRole("button", { name: `展开项目 ${projectName}` }))
      .toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "收起未分配" }).press("Space");
    await expect(page.getByRole("button", { name: "展开未分配" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: threadName, exact: true })).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole("button", { name: `展开项目 ${projectName}` }))
      .toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: "展开未分配" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: threadName, exact: true })).toHaveCount(0);
    await expect(page.getByPlaceholder("Do anything… / $ @")).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("project-collapse-restored.png"),
    });

    await page.getByRole("button", { name: `展开项目 ${projectName}` }).click();
    const expandedProject = page.getByRole("button", { name: `收起项目 ${projectName}` });
    await expect(expandedProject).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", {
      name: `在 ${projectName} 中新建根分组`,
    }).click();
    await page.getByRole("dialog", { name: "新建分组" })
      .getByRole("button", { name: "取消" }).click();
    await expect(expandedProject).toHaveAttribute("aria-expanded", "true");
  } finally {
    try {
      if (threadId) {
        await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`);
      }
    } finally {
      try {
        if (projectCreated) {
          await localBackend.delete(`/v1/projects/${encodeURIComponent(projectId)}`);
        }
      } finally {
        await page.evaluate((key) => localStorage.removeItem(key), settingsKey)
          .catch(() => undefined);
        await rm(projectRoot, { recursive: true, force: true });
      }
    }
  }
});
