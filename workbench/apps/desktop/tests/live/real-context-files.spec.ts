import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import type { Page } from "@playwright/test";

import type { LocalBackendTestMethod } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

test("real desktop restores and uses frozen Project context without leaking its root", async ({ page, localBackend, workspace }, testInfo) => {
  test.setTimeout(360_000);
  const localApi = <T>(
    _page: Page,
    method: LocalBackendTestMethod,
    path: string,
    body?: unknown,
  ): Promise<T> => localBackend.request(method, path, body);
  const fixtureParent = resolve(workspace, "target");
  const suffix = `${Date.now()}-${process.pid}-${testInfo.workerIndex}`;
  const projectId = `context-files-e2e-${suffix}`;
  const projectName = `Context Files E2E ${suffix}`;
  const threadName = `Context files turn ${suffix}`;
  const fileName = `context-marker-${suffix}.txt`;
  const relativeFile = `nested/deeper/${fileName}`;
  const projectRoot = resolve(fixtureParent, `context-files-e2e-${suffix}`);
  const escapeRoot = resolve(fixtureParent, `context-files-escape-${suffix}`);
  const escapeLink = join(projectRoot, "nested", "escape-candidate");
  const turnMarker = `REAL_CONTEXT_FILES_OK_${suffix}`;
  const screenshots: string[] = [];
  const storeSnapshots: unknown[] = [];
  let projectCreated = false;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let primaryError: unknown;

  assertSafeFixturePath(fixtureParent, projectRoot);
  assertSafeFixturePath(fixtureParent, escapeRoot);

  try {
    await mkdir(join(projectRoot, "nested", "deeper"), { recursive: true });
    await mkdir(join(projectRoot, "assets"), { recursive: true });
    await mkdir(escapeRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.txt"), `fixture ${suffix}\n`, "utf8");
    await writeFile(join(projectRoot, relativeFile), `frozen context ${suffix}\n`, "utf8");
    await writeFile(join(projectRoot, "assets", "sample.bin"), Buffer.from([0, 255, 17, 34, 0, 128]));
    await writeFile(join(projectRoot, ".hidden-context.txt"), "hidden fixture must stay excluded\n", "utf8");
    await writeFile(join(escapeRoot, "outside-secret.txt"), `OUTSIDE_${suffix}\n`, "utf8");
    await symlink(escapeRoot, escapeLink, "junction");

    await page.reload();
    await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();

    await localApi(page!, "POST", "/v1/projects", {
      id: projectId,
      name: projectName,
      root: projectRoot,
    });
    projectCreated = true;
    const providers = await localApi(page!, "GET", "/v1/providers") as {
      defaultModel: string;
      modelProviders: Array<{
        selectable: boolean;
        credentialStatus: string;
        models: Array<{ id: string }>;
      }>;
    };
    const readyModels = providers.modelProviders
      .filter((provider) => provider.selectable && [
        "verified", "managed", "environmentOverride",
      ].includes(provider.credentialStatus))
      .flatMap((provider) => provider.models);
    const selectedModel = readyModels.find((model) => model.id === "deepseek/deepseek-v4-pro")?.id
      ?? readyModels.find((model) => model.id === "deepseek/deepseek-v4-flash")?.id
      ?? readyModels.find((model) => model.id === providers.defaultModel)?.id
      ?? readyModels[0]?.id;
    test.skip(!selectedModel, "requires one selectable live Provider model");
    if (!selectedModel) return;
    const thread = await localApi(page!, "POST", "/v1/threads", {
      cwd: projectRoot,
      ephemeral: false,
      model: selectedModel,
      modelProvider: "catalyst",
    }) as { id: string };
    threadId = thread.id;
    await localApi(page!, "POST", `/v1/threads/${encodeURIComponent(thread.id)}/name`, {
      name: threadName,
    });

    await page!.reload();
    await expect(page!.getByRole("application", { name: "Cata" })).toBeVisible();
    await selectConversation(page!, projectName, threadName);
    await expect.poll(() => safeStoreSnapshot(page!, projectId, thread.id)).toMatchObject({
      activeProjectId: projectId,
      activeThreadId: thread.id,
    });
    await expect(page!.getByLabel("发送消息"), "active production account/provider is required")
      .toBeEnabled();

    await page!.getByRole("button", { name: "项目文件" }).click();
    await expect(page!.getByRole("complementary", { name: "项目文件面板" })).toBeVisible();
    await expect(page!.getByRole("heading", { name: projectName })).toBeVisible();
    await page!.getByRole("button", { name: "展开 nested" }).click();
    await page!.getByRole("button", { name: "展开 deeper" }).click();
    await expect(page!.getByRole("treeitem", { name: new RegExp(escapeRegex(fileName)) })).toBeVisible();
    await expect(page!.getByText(".hidden-context.txt")).toHaveCount(0);
    await expect(page!.getByText("escape-candidate")).toHaveCount(0);

    await page!.getByRole("button", { name: "搜索", exact: true }).click();
    await page!.getByRole("combobox", { name: "搜索项目文件" }).fill(fileName);
    await page!.getByRole("option", { name: `文件 ${relativeFile}` }).click();
    await expect(page!.getByRole("dialog", { name: `搜索 ${projectName} 文件` })).toBeHidden();
    await expect(page!.getByRole("tab", { name: "预览" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page!.getByLabel(`${fileName} 预览`)).toContainText(`frozen context ${suffix}`);

    const composerMention = page!.getByLabel("发送消息");
    await composerMention.fill("@");
    const mentionPicker = page!.getByRole("dialog", { name: "选择上下文" });
    await mentionPicker.getByRole("textbox", { name: "搜索上下文" }).fill(fileName);
    await mentionPicker.getByRole("option", { name: new RegExp(escapeRegex(relativeFile)) }).click();
    await expect(composerMention).toHaveValue("");
    await expect(page!.getByLabel("已选上下文").getByText(relativeFile)).toBeVisible();

    const escaped = await localApi(
      page!,
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/file-search?q=${encodeURIComponent(`OUTSIDE_${suffix}`)}&limit=20`,
    ) as { matches: unknown[] };
    expect(escaped.matches, "symlink escape target must not be searchable").toEqual([]);

    const frozen = page!.getByRole("region", { name: "Frozen Context" });
    await expect(frozen).toContainText("Revision 0");
    await frozen.getByRole("button", { name: "Add reference" }).click();
    const contextPicker = page!.getByRole("dialog", { name: "选择上下文" });
    await contextPicker.getByRole("textbox", { name: "搜索上下文" }).fill(fileName);
    await contextPicker.getByRole("option", { name: new RegExp(escapeRegex(relativeFile)) }).click();
    await frozen.getByRole("button", { name: "Save frozen context" }).click();
    await expect(frozen).toContainText("Revision 1");
    await expect(frozen.getByText(relativeFile)).toBeVisible();
    await expect(frozen.locator(".context-manifest-metadata"))
      .toHaveText(/^[0-9a-f]{64} · 37 B$/);

    const beforeRestart = await localApi(
      page!,
      "GET",
      `/v1/threads/${encodeURIComponent(thread.id)}/context`,
    ) as ContextSnapshot;
    expect(beforeRestart).toMatchObject({
      revision: 1,
      references: [{ projectId, relativePath: relativeFile, kind: "file" }],
    });
    storeSnapshots.push(await safeStoreSnapshot(page!, projectId, thread.id));
    assertNoAbsoluteRoot(storeSnapshots, projectRoot, "React store snapshot before restart");
    screenshots.push(await safeScreenshot(page!, testInfo.outputPath("frozen-before-restart.png"), projectRoot));

    const composer = page!.getByLabel("发送消息");
    await composer.fill(`不要调用工具，只回复 ${turnMarker}`);
    await page!.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page!.getByTestId("optimistic-user-message")).toBeVisible();

    await expect.poll(async () => {
      const current = await localApi(
        page!,
        "GET",
        `/v1/threads/${encodeURIComponent(thread.id)}`,
      ) as { turns: Array<{ id?: string; state: string }> };
      turnId = current.turns.at(-1)?.id;
      return current.turns.at(-1)?.state;
    }, { timeout: 180_000 }).toBe("completed");
    await expect(page!.locator(".message-agentMessage", { hasText: turnMarker })).toBeVisible();
    screenshots.push(await safeScreenshot(page!, testInfo.outputPath("real-turn-completed.png"), projectRoot));

    await shutdownLocalBackend(page!);
    await page!.reload();
    await expect(page!.getByRole("application", { name: "Cata" })).toBeVisible();
    await selectConversation(page!, projectName, threadName);
    await expect.poll(() => safeStoreSnapshot(page!, projectId, thread.id)).toMatchObject({
      activeProjectId: projectId,
      activeThreadId: thread.id,
    });
    const restored = page!.getByRole("region", { name: "Frozen Context" });
    await expect(restored).toContainText("Revision 1");
    await expect(restored.getByText(relativeFile)).toBeVisible();
    const afterRestart = await localApi(
      page!,
      "GET",
      `/v1/threads/${encodeURIComponent(thread.id)}/context`,
    ) as ContextSnapshot;
    expect(afterRestart).toEqual(beforeRestart);
    storeSnapshots.push(await safeStoreSnapshot(page!, projectId, thread.id));
    assertNoAbsoluteRoot(storeSnapshots, projectRoot, "React store snapshot after restart");

    await page!.getByRole("button", { name: "项目文件" }).click();
    await page!.getByRole("button", { name: "展开 nested" }).click();
    await page!.getByRole("button", { name: "展开 deeper" }).click();
    const nestedFile = page!.getByRole("treeitem", { name: new RegExp(escapeRegex(fileName)) });
    await expect(nestedFile.locator(".file-tree-metadata span")).not.toHaveText("2 KB");
    await writeFile(join(projectRoot, relativeFile), Buffer.alloc(2_048, 65));
    await expect(restored.getByText("Changed"), "frozen reference invalidation marker").toBeVisible({
      timeout: 30_000,
    });
    await expect(nestedFile.locator(".file-tree-metadata span"), "visible branch refresh")
      .toHaveText("2 KB", { timeout: 30_000 });
    const invalidations = await localApi(
      page!,
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/file-invalidations`,
    ) as { changedPaths: string[]; revision: number };
    expect(invalidations.revision).toBeGreaterThan(0);
    expect(invalidations.changedPaths).toContain(relativeFile);
    storeSnapshots.push(await safeStoreSnapshot(page!, projectId, thread.id));
    assertNoAbsoluteRoot(storeSnapshots, projectRoot, "React store snapshot after invalidation");
    screenshots.push(await safeScreenshot(page!, testInfo.outputPath("context-invalidated.png"), projectRoot));

    await testInfo.attach("real-context-files-evidence.json", {
      body: JSON.stringify({
        pageUrl: page.url(),
        projectId,
        relativeFile,
        revision: afterRestart.revision,
        screenshots,
        storeSnapshots,
        turnId,
      }, null, 2),
      contentType: "application/json",
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (!page.isClosed() && threadId && turnId) {
      await localApi(
        page,
        "POST",
        `/v1/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/interrupt`,
      ).catch(() => undefined);
    }
    if (!page.isClosed() && threadId) {
      await localApi(page, "GET", `/v1/threads/${encodeURIComponent(threadId)}/context`)
        .then(async (value) => {
          const context = value as ContextSnapshot;
          if (context.references.length === 0) return;
          await localApi(page!, "PUT", `/v1/threads/${encodeURIComponent(threadId!)}/context`, {
            expectedRevision: context.revision,
            references: [],
          });
        })
        .catch((error) => cleanupErrors.push(error));
      await localApi(page, "DELETE", `/v1/threads/${encodeURIComponent(threadId)}`)
        .catch((error) => cleanupErrors.push(error));
    }
    if (!page.isClosed() && projectCreated) {
      await localApi(page, "DELETE", `/v1/projects/${encodeURIComponent(projectId)}`)
        .catch((error) => cleanupErrors.push(error));
      await localApi(page, "GET", "/v1/projects").then((projects) => {
        const data = (projects as { data: Array<{ id: string }> }).data;
        if (data.some((project) => project.id === projectId)) {
          cleanupErrors.push(new Error(`Project cleanup did not remove ${projectId}`));
        }
      }).catch((error) => cleanupErrors.push(error));
    }
    await rm(escapeLink, { force: true }).catch((error) => cleanupErrors.push(error));
    await rm(projectRoot, { recursive: true, force: true }).catch((error) => cleanupErrors.push(error));
    await rm(escapeRoot, { recursive: true, force: true }).catch((error) => cleanupErrors.push(error));
    for (const path of [projectRoot, escapeRoot]) {
      await access(path).then(
        () => cleanupErrors.push(new Error(`Fixture cleanup left ${path}`)),
        () => undefined,
      );
    }
    if (cleanupErrors.length && primaryError === undefined) {
      throw new AggregateError(cleanupErrors, "real context fixture cleanup failed");
    }
  }
});

type ContextSnapshot = {
  references: Array<{ kind: "directory" | "file"; projectId: string; relativePath: string }>;
  revision: number;
};

function assertSafeFixturePath(parent: string, candidate: string): void {
  const child = relative(parent, candidate);
  if (!child || child.startsWith("..") || resolve(parent, child) !== candidate) {
    throw new Error(`unsafe fixture path: ${candidate}`);
  }
}

function rootVariants(root: string): string[] {
  return [...new Set([
    root,
    root.replaceAll("\\", "/"),
    JSON.stringify(root).slice(1, -1),
  ].map((value) => value.toLocaleLowerCase()))];
}

function assertNoAbsoluteRoot(value: unknown, root: string, label: string): void {
  const serialized = (typeof value === "string" ? value : JSON.stringify(value)).toLocaleLowerCase();
  for (const variant of rootVariants(root)) expect(serialized, label).not.toContain(variant);
}

async function safeScreenshot(page: Page, path: string, root: string): Promise<string> {
  const body = await page.locator("body").innerText();
  assertNoAbsoluteRoot(body, root, `visible DOM before ${path}`);
  await page.screenshot({ path });
  const bytes = await readFile(path);
  for (const variant of rootVariants(root)) {
    expect(bytes.includes(Buffer.from(variant, "utf8")), `PNG bytes for ${path}`).toBe(false);
    expect(bytes.includes(Buffer.from(variant, "utf16le")), `PNG bytes for ${path}`).toBe(false);
  }
  return path;
}

async function safeStoreSnapshot(page: Page, projectId: string, threadId?: string): Promise<unknown> {
  return page.evaluate(({ projectId, threadId }) => {
    const app = document.querySelector('[role="application"]');
    const key = app && Object.keys(app).find((candidate) => candidate.startsWith("__reactFiber$"));
    let fiber = key ? (app as unknown as Record<string, any>)[key] : null;
    let runtime: any = null;
    while (fiber && !runtime) {
      runtime = fiber.memoizedProps?.runtime;
      fiber = fiber.return;
    }
    if (!runtime?.store?.getState) throw new Error("React runtime store is unavailable");
    const state = runtime.store.getState();
    return {
      activeProjectId: state.activeProjectId,
      activeThreadId: state.activeThreadId,
      context: threadId ? state.contextByThread[threadId] ?? null : null,
      contextDraft: threadId ? state.contextDraftByThread[threadId] ?? null : null,
      fileInvalidation: state.fileInvalidationsByProject[projectId] ?? null,
      filePages: state.filePagesByProject[projectId] ?? {},
      fileSearch: state.fileSearchByProject[projectId] ?? null,
    };
  }, { projectId, threadId });
}

async function shutdownLocalBackend(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.catalystDesktop.shutdownLocalBackend();
  });
}

async function selectConversation(page: Page, projectName: string, threadName: string): Promise<void> {
  const conversation = page.getByRole("button", { name: threadName, exact: true });
  const navigation = page.getByRole("group", { name: "projects" });
  const projectsToggle = navigation.getByRole("button", { name: /^(展开|收起) projects$/ });
  await expect(projectsToggle).toBeVisible();
  if (await projectsToggle.getAttribute("aria-expanded") === "false") {
    await projectsToggle.click();
    await expect(projectsToggle).toHaveAttribute("aria-expanded", "true");
  }
  if (!await conversation.isVisible().catch(() => false)) {
    const project = navigation.getByRole("group", { name: projectName });
    if (await project.isVisible().catch(() => false)) {
      const projectToggle = project.getByRole("button", {
        name: new RegExp(`^(展开|收起)项目 ${escapeRegex(projectName)}$`),
      });
      if (await projectToggle.getAttribute("aria-expanded") === "false") {
        await projectToggle.click();
      }
    }
    const unassignedToggle = navigation.getByRole("button", { name: /^(展开|收起)未分配$/ });
    if (await unassignedToggle.isVisible().catch(() => false)
      && await unassignedToggle.getAttribute("aria-expanded") === "false") {
      await unassignedToggle.click();
    }
  }
  await expect(conversation).toBeVisible();
  await conversation.click();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
