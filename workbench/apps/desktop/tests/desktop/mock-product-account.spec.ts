// Boundary: local-only Product Account E2E; the driver controls Main directly, never through Renderer.

import { resolve } from "node:path";

import { expect, test } from "../support/desktop-fixture";

test.skip(
  process.env.CATALYST_E2E_PRODUCT_ACCOUNT !== "mock",
  "set CATALYST_E2E_PRODUCT_ACCOUNT=mock to run the local-only account matrix",
);

test("mock authority preserves A/B data and production account semantics", async ({
  localBackend,
  mockProductAccount,
  page,
  workspace,
}) => {
  const status = () => localBackend.get<{
    access: "signedOut" | "active" | "expired" | "revoked" | "switching";
    accountEpoch: number;
    authoritySource: "live" | "lastKnownGood";
  }>("/v1/account/status");
  const listThreads = () => localBackend.get<{ data: Array<{ id: string; name?: string }> }>(
    "/v1/threads?limit=100",
  );
  const epochs: number[] = [];
  let threadA: string | null = null;
  let threadB: string | null = null;

  expect((await status()).access).toBe("signedOut");
  await mockProductAccount.transition("activeA");
  epochs.push((await status()).accountEpoch);
  threadA = (await localBackend.post<{ id: string }>("/v1/threads", {
    cwd: resolve(workspace),
    ephemeral: false,
  })).id;
  await localBackend.post(`/v1/threads/${encodeURIComponent(threadA)}/name`, { name: "Fixture A" });
  await expect(page.getByRole("button", { name: "Fixture A", exact: true })).toBeVisible();

  await mockProductAccount.transition("switching");
  const switching = await status();
  epochs.push(switching.accountEpoch);
  expect(switching.access).toBe("switching");
  await expect(page.getByRole("button", { name: "Fixture A", exact: true })).toHaveCount(0);

  await mockProductAccount.transition("activeB");
  epochs.push((await status()).accountEpoch);
  expect((await listThreads()).data.some((thread) => thread.id === threadA)).toBe(false);
  threadB = (await localBackend.post<{ id: string }>("/v1/threads", {
    cwd: resolve(workspace),
    ephemeral: false,
  })).id;
  await localBackend.post(`/v1/threads/${encodeURIComponent(threadB)}/name`, { name: "Fixture B" });
  await expect(page.getByRole("button", { name: "Fixture B", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fixture A", exact: true })).toHaveCount(0);

  await mockProductAccount.transition("switching");
  epochs.push((await status()).accountEpoch);
  await mockProductAccount.transition("activeA");
  epochs.push((await status()).accountEpoch);
  const restoredA = await listThreads();
  expect(restoredA.data.some((thread) => thread.id === threadA)).toBe(true);
  expect(restoredA.data.some((thread) => thread.id === threadB)).toBe(false);
  await expect(page.getByRole("button", { name: "Fixture A", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fixture B", exact: true })).toHaveCount(0);

  await mockProductAccount.transition("degraded");
  const degraded = await status();
  epochs.push(degraded.accountEpoch);
  expect(degraded).toMatchObject({ access: "active", authoritySource: "lastKnownGood" });
  expect((await listThreads()).data.some((thread) => thread.id === threadA)).toBe(true);
  await expect(localBackend.post(`/v1/threads/${encodeURIComponent(threadA)}/name`, {
    name: "blocked",
  })).rejects.toMatchObject({ code: "product_account_authority_unavailable" });

  await mockProductAccount.transition("serviceRecovery");
  const recovered = await status();
  epochs.push(recovered.accountEpoch);
  expect(recovered).toMatchObject({ access: "active", authoritySource: "live" });
  await expect(page.getByRole("button", { name: "Fixture A", exact: true })).toBeVisible();
  await localBackend.post(`/v1/threads/${encodeURIComponent(threadA)}/name`, {
    name: "Fixture A Recovered",
  });
  await expect(page.getByRole("button", { name: "Fixture A Recovered", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fixture B", exact: true })).toHaveCount(0);

  await mockProductAccount.transition("expired");
  epochs.push((await status()).accountEpoch);
  expect((await status()).access).toBe("expired");
  await mockProductAccount.transition("activeA");
  epochs.push((await status()).accountEpoch);
  await mockProductAccount.transition("revoked");
  epochs.push((await status()).accountEpoch);
  expect((await status()).access).toBe("revoked");
  expect(epochs.every((epoch, index) => index === 0 || epoch > epochs[index - 1])).toBe(true);

  await mockProductAccount.transition("activeB");
  if (threadB) await localBackend.delete(`/v1/threads/${encodeURIComponent(threadB)}`);
  await mockProductAccount.transition("activeA");
  if (threadA) await localBackend.delete(`/v1/threads/${encodeURIComponent(threadA)}`);
});
