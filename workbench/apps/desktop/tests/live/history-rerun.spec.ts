import type { Page } from "@playwright/test";

import type { LocalBackendTestClient } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

test("middle and first historical messages rerun in isolated native forks", async ({ page, localBackend, workspace }) => {
  const suffix = `${Date.now()}`;
  const prompts = [1, 2, 3].map((index) =>
    `不要调用工具，只回复 HISTORY_${index}_OK_${suffix}`
  );
  const editedMiddle = `不要调用工具，只回复 HISTORY_EDIT_MIDDLE_OK_${suffix}`;
  const editedFirst = `不要调用工具，只回复 HISTORY_EDIT_FIRST_OK_${suffix}`;
  const createdThreadIds: string[] = [];

  try {
    const selectedModel = await selectReadyModel(localBackend);
    test.skip(!selectedModel, "requires one selectable live Provider model");
    const source = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: workspace,
      ephemeral: false,
      model: selectedModel,
      modelProvider: "catalyst",
    });
    createdThreadIds.push(source.id);
    for (const prompt of prompts) {
      await startAndWait(localBackend, source.id, prompt);
    }

    await page.reload();
    await selectThread(page, source.id);
    await expect(page.getByText(prompts[2], { exact: true })).toBeVisible();

    const beforeMiddle = await listThreadIds(localBackend);
    const middleMessage = userMessage(page, prompts[1]);
    await middleMessage.hover();
    await middleMessage.getByRole("button", { name: "编辑并重新执行" }).click();
    await page.getByRole("textbox", { name: "消息内容" }).fill(editedMiddle);
    await page.getByRole("button", { name: "创建副本并执行" }).click();
    const middleForkId = await expectNewThread(localBackend, beforeMiddle);
    createdThreadIds.push(middleForkId);
    await waitForTurn(localBackend, middleForkId);
    const middleFork = await readThread(localBackend, middleForkId);
    expect(userPrompts(middleFork)).toEqual([prompts[0], editedMiddle]);
    expect(userPrompts(await readThread(localBackend, source.id))).toEqual(prompts);
    await localBackend.delete(`/v1/threads/${encodeURIComponent(middleForkId)}`);

    await page.reload();
    await selectThread(page, source.id);
    const beforeFirst = await listThreadIds(localBackend);
    const firstMessage = userMessage(page, prompts[0]);
    await firstMessage.hover();
    await firstMessage.getByRole("button", { name: "编辑并重新执行" }).click();
    await page.getByRole("textbox", { name: "消息内容" }).fill(editedFirst);
    await page.getByRole("button", { name: "创建副本并执行" }).click();
    const firstForkId = await expectNewThread(localBackend, beforeFirst);
    createdThreadIds.push(firstForkId);
    await waitForTurn(localBackend, firstForkId);
    expect(userPrompts(await readThread(localBackend, firstForkId))).toEqual([editedFirst]);
    expect(userPrompts(await readThread(localBackend, source.id))).toEqual(prompts);
  } finally {
    for (const threadId of createdThreadIds.reverse()) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`)
        .catch(() => undefined);
    }
  }
});

async function startAndWait(localBackend: LocalBackendTestClient, threadId: string, prompt: string) {
  await localBackend.post(`/v1/threads/${encodeURIComponent(threadId)}/turns`, {
    prompt,
    activeProfile: { type: "default" },
    contextReferences: [],
    explicitSkills: [],
    externalCapabilities: [],
  });
  await waitForTurn(localBackend, threadId);
}

async function selectReadyModel(localBackend: LocalBackendTestClient): Promise<string | undefined> {
  const providers = await localBackend.get<{
    defaultModel: string;
    modelProviders: Array<{
      selectable: boolean;
      credentialStatus: string;
      models: Array<{ id: string }>;
    }>;
  }>("/v1/providers");
  const ready = providers.modelProviders
    .filter((provider) => provider.selectable && [
      "verified", "managed", "environmentOverride",
    ].includes(provider.credentialStatus))
    .flatMap((provider) => provider.models.map((model) => model.id));
  const selected = ready.find((model) => model === "deepseek/deepseek-v4-pro")
    ?? ready.find((model) => model === "deepseek/deepseek-v4-flash")
    ?? ready.find((model) => model === providers.defaultModel)
    ?? ready[0];
  return selected;
}

async function waitForTurn(localBackend: LocalBackendTestClient, threadId: string) {
  await expect.poll(async () => {
    try {
      const thread = await readThread(localBackend, threadId);
      return thread.turns.at(-1)?.state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("Local Backend GET")
        && message.includes("failed: 502")
      ) {
        return "initializing";
      }
      throw error;
    }
  }, { timeout: 60_000 }).toBe("completed");
}

async function expectNewThread(localBackend: LocalBackendTestClient, before: Set<string>): Promise<string> {
  let created: string | undefined;
  await expect.poll(async () => {
    created = [...await listThreadIds(localBackend)].find((id) => !before.has(id));
    return created;
  }).toBeTruthy();
  return created!;
}

async function listThreadIds(localBackend: LocalBackendTestClient): Promise<Set<string>> {
  const list = await localBackend.get<{
    data: Array<{ id: string }>;
  }>("/v1/threads?archived=false&limit=100");
  return new Set(list.data.map((thread) => thread.id));
}

interface ThreadDto {
  turns: Array<{
    state: string;
    items: Array<{ kind: string; text?: string }>;
  }>;
}

function userMessage(page: Page, prompt: string) {
  return page.locator("article.message-userMessage").filter({ hasText: prompt });
}

async function selectThread(page: Page, threadId: string) {
  await page.locator(`[data-thread-id="${threadId}"]`).getByRole("button").first().click();
}

async function readThread(localBackend: LocalBackendTestClient, threadId: string): Promise<ThreadDto> {
  return localBackend.get(`/v1/threads/${encodeURIComponent(threadId)}`);
}

function userPrompts(thread: ThreadDto): string[] {
  return thread.turns.flatMap((turn) =>
    turn.items
      .filter((item) => item.kind === "userMessage")
      .map((item) => item.text ?? "")
  );
}
