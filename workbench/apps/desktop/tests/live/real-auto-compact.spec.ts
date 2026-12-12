import type { LocalBackendTestClient } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

test("native automatic compaction runs before the next real Provider turn", async ({ page, localBackend, workspace }, testInfo) => {
  test.setTimeout(300_000);
  await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();

  const original = await readSettings(localBackend);
  const suffix = `${Date.now()}`;
  const firstMarker = `AUTO_COMPACT_FIRST_${suffix}`;
  const secondMarker = `AUTO_COMPACT_SECOND_${suffix}`;
  let threadId: string | undefined;
  let primaryError: unknown;
  try {
    await writeSettings(localBackend, { enabled: true, thresholdTokens: 5_000, scope: "total" });
    expect(await readSettings(localBackend)).toEqual({
      enabled: true,
      thresholdTokens: 5_000,
      scope: "total",
    });

    const selectedModel = await selectReadyModel(localBackend);
    test.skip(!selectedModel, "requires one selectable live Provider model with a reviewed context window");
    if (!selectedModel) return;
    const thread = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: workspace,
      ephemeral: false,
      model: selectedModel.id,
      modelProvider: "catalyst",
    });
    threadId = thread.id;

    await startAndWait(localBackend, thread.id, `不要调用任何工具，只回复 ${firstMarker}`);
    const afterFirst = await readThread(localBackend, thread.id);
    expect(agentMessages(afterFirst)).toContain(firstMarker);
    expect(compactionCount(afterFirst)).toBe(0);

    await startAndWait(localBackend, thread.id, `不要调用任何工具，只回复 ${secondMarker}`);
    const afterSecond = await readThread(localBackend, thread.id);
    expect(agentMessages(afterSecond)).toContain(secondMarker);
    expect(compactionCount(afterSecond)).toBe(1);

    await page!.reload();
    await page!.locator(`[data-thread-id="${thread.id}"]`).getByRole("button").first().click();
    await expect(page!.getByText("已压缩上下文", { exact: true })).toHaveCount(1);
    await expect(page!.getByText(secondMarker, { exact: true })).toBeVisible();
    const contextUsage = page!.getByLabel("上下文用量");
    await expect(contextUsage).toContainText("有效上限 5K");
    await expect(contextUsage).toContainText("完整窗口");
    await expect(contextUsage).toHaveAttribute(
      "data-full-context-window",
      selectedModel.effectiveContextWindow.toString(),
    );
    await page!.screenshot({ path: testInfo.outputPath("native-auto-compact-completed.png") });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (threadId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`)
        .catch((error) => cleanupErrors.push(error));
    }
    await writeSettings(localBackend, original).catch((error) => cleanupErrors.push(error));
    if (cleanupErrors.length && primaryError === undefined) {
      throw new AggregateError(cleanupErrors, "automatic compact fixture cleanup failed");
    }
  }
});

interface AutoCompactSettings {
  enabled: boolean;
  thresholdTokens?: number;
  scope: "total" | "bodyAfterPrefix";
}

interface ThreadDto {
  turns: Array<{
    state: string;
    items: Array<{ kind: string; text?: string }>;
  }>;
}

async function readSettings(localBackend: LocalBackendTestClient): Promise<AutoCompactSettings> {
  return localBackend.get("/v1/context-compaction/settings");
}

async function writeSettings(localBackend: LocalBackendTestClient, settings: AutoCompactSettings): Promise<void> {
  await localBackend.post("/v1/context-compaction/settings", settings);
}

async function selectReadyModel(
  localBackend: LocalBackendTestClient,
): Promise<{ id: string; effectiveContextWindow: number } | undefined> {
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
  const reviewedContextWindows = new Map([
    ["deepseek/deepseek-v4-pro", 272_000],
    ["deepseek/deepseek-v4-flash", 1_000_000],
  ]);
  const selected = [
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-v4-flash",
    providers.defaultModel,
    ...ready,
  ].find((model) => ready.includes(model) && reviewedContextWindows.has(model));
  if (!selected) return undefined;
  const officialContextWindow = reviewedContextWindows.get(selected)!;
  return {
    id: selected,
    // Codex reserves 5% for system prompts, tool overhead, and model output.
    effectiveContextWindow: Math.floor(officialContextWindow * 95 / 100),
  };
}

async function startAndWait(localBackend: LocalBackendTestClient, threadId: string, prompt: string): Promise<void> {
  await localBackend.post(`/v1/threads/${encodeURIComponent(threadId)}/turns`, {
    prompt,
    activeProfile: { type: "default" },
    contextReferences: [],
    explicitSkills: [],
    externalCapabilities: [],
  });
  await expect.poll(async () => {
    try {
      return (await readThread(localBackend, threadId)).turns.at(-1)?.state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("failed: 502") && message.includes("runtime_request_failed")) {
        return "initializing";
      }
      throw error;
    }
  }, { timeout: 180_000, intervals: [500, 1_000, 2_000] }).toBe("completed");
}

async function readThread(localBackend: LocalBackendTestClient, threadId: string): Promise<ThreadDto> {
  return localBackend.get(`/v1/threads/${encodeURIComponent(threadId)}`);
}

function agentMessages(thread: ThreadDto): string[] {
  return thread.turns.flatMap((turn) => turn.items
    .filter((item) => item.kind === "agentMessage")
    .map((item) => item.text ?? ""));
}

function compactionCount(thread: ThreadDto): number {
  return thread.turns.flatMap((turn) => turn.items)
    .filter((item) => item.kind === "contextCompaction").length;
}
