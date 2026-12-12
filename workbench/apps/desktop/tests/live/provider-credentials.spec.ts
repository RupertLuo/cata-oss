import { expect, test } from "../support/desktop-fixture";

const disposableProvider = process.env.CATALYST_DISPOSABLE_CREDENTIAL_PROVIDER;
const disposableCredential = process.env.CATALYST_DISPOSABLE_CREDENTIAL_VALUE;

test.use({ screenshot: "off", trace: "off", video: "off" });

test("real desktop lists authoritative Provider and Credential resources", async ({ page, localBackend }) => {
  await page.reload();
  await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
  const providers = await localBackend.get<{
    modelProviders: unknown[];
    searchServices: unknown[];
  }>("/v1/providers");
  const credentials = await localBackend.get<{ data: unknown[] }>("/v1/credentials");
  expect(providers.modelProviders.length + providers.searchServices.length).toBeGreaterThan(0);
  expect(credentials.data.length).toBeGreaterThan(0);
});

test("disposable Credential survives restart, revalidates, and deletes", async ({ page, localBackend }) => {
  test.skip(
    !disposableProvider || !disposableCredential,
    "requires CATALYST_DISPOSABLE_CREDENTIAL_PROVIDER and CATALYST_DISPOSABLE_CREDENTIAL_VALUE",
  );
  let cleanupRequired = false;
  try {
    await page.reload();
    await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
    const path = `/v1/credentials/${encodeURIComponent(disposableProvider!)}`;
    const initial = await localBackend.get<{
      data: Array<{ providerId: string; status: string }>;
    }>("/v1/credentials");
    expect(initial.data.find((entry) => entry.providerId === disposableProvider)?.status)
      .toBe("missing");
    cleanupRequired = true;
    await localBackend.post(`${path}/store`, { value: disposableCredential });
    const stored = await localBackend.get<{ data: unknown[] }>("/v1/credentials");
    const secretExposed = JSON.stringify(stored).includes(disposableCredential!);
    expect(secretExposed).toBe(false);

    await page.evaluate(async () => {
      await window.catalystDesktop.shutdownLocalBackend();
    });
    await page.reload();
    await expect.poll(async () => {
      const response = await localBackend.get<{
        data: Array<{ providerId: string; status: string }>;
      }>("/v1/credentials");
      return response.data.find((entry) => entry.providerId === disposableProvider)?.status;
    }).not.toBe("missing");

    await localBackend.post(`${path}/revalidate`);
    await localBackend.delete(path);
    cleanupRequired = false;
    await expect.poll(async () => {
      const response = await localBackend.get<{
        data: Array<{ providerId: string; status: string }>;
      }>("/v1/credentials");
      return response.data.find((entry) => entry.providerId === disposableProvider)?.status;
    }).toBe("missing");
  } finally {
    if (cleanupRequired) {
      const path = `/v1/credentials/${encodeURIComponent(disposableProvider!)}`;
      await localBackend.delete(path);
      const restored = await localBackend.get<{
        data: Array<{ providerId: string; status: string }>;
      }>("/v1/credentials");
      expect(restored.data.find((entry) => entry.providerId === disposableProvider)?.status)
        .toBe("missing");
    }
  }
});
