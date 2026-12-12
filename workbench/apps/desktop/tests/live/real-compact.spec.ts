import { expect, test } from "../support/desktop-fixture";

test("real desktop compacts one loaded idle thread through native Codex", async ({ page, localBackend, workspace }, testInfo) => {
  await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
  const providers = await localBackend.get<ProviderCatalog>("/v1/providers");
  const selectedModel = selectReadyModel(providers);
  test.skip(!selectedModel, "requires one selectable live Provider model");

  const suffix = `${Date.now()}`;
  const name = `Compact lifecycle ${suffix}`;
  let threadId: string | undefined;
  try {
    const thread = await localBackend.post<{ id: string }>("/v1/threads", {
      cwd: workspace,
      ephemeral: false,
      model: selectedModel,
      modelProvider: "catalyst",
    });
    threadId = thread.id;
    await localBackend.post(`/v1/threads/${encodeURIComponent(thread.id)}/name`, {
      name,
    });
    await localBackend.post(`/v1/threads/${encodeURIComponent(thread.id)}/turns`, {
      prompt: `不要调用工具，只回复 COMPACT_READY_${suffix}`,
      activeProfile: { type: "default" },
      explicitSkills: [],
      externalCapabilities: [],
    });
    await expect.poll(async () => {
      const current = await localBackend.get<{ turns: Array<{ state: string }> }>(
        `/v1/threads/${encodeURIComponent(thread.id)}`,
      );
      return current.turns.at(-1)?.state;
    }, { timeout: 60_000 }).toBe("completed");

    await page.reload();
    await page.getByRole("button", { name, exact: true }).click();
    const compact = page.getByRole("button", { name: "压缩上下文" });
    await expect(compact).toBeEnabled();
    const completed = page.getByText("已压缩上下文");
    expect(await completed.count()).toBe(0);

    await compact.click();
    await expect.poll(async () => {
      if (await page.getByRole("status", { name: "正在压缩上下文" }).count()) {
        return "pending";
      }
      return await completed.count() === 1 ? "completed" : "waiting";
    }).not.toBe("waiting");
    await expect(completed).toHaveCount(1, { timeout: 180_000 });
    await expect(page.getByRole("button", { name: "压缩上下文" })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("native-compact-completed.png") });
  } finally {
    if (threadId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`)
        .catch(() => undefined);
    }
  }
});

interface ProviderCatalog {
  defaultModel: string;
  modelProviders: Array<{
    selectable: boolean;
    credentialStatus: string;
    models: Array<{ id: string }>;
  }>;
}

function selectReadyModel(providers: ProviderCatalog): string | undefined {
  const ready = providers.modelProviders
    .filter((provider) => provider.selectable
      && ["verified", "managed", "environmentOverride"].includes(provider.credentialStatus))
    .flatMap((provider) => provider.models.map((model) => model.id));
  return ready.find((model) => model === providers.defaultModel) ?? ready[0];
}
