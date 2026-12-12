// Boundary: Desktop contract smoke; proves the final account gate and Local Backend capability wiring.

import { expect, test } from "../support/desktop-fixture";

test("desktop reaches the signed-out account gate through the local capability", async ({
  localBackend,
  page,
}) => {
  await expect(page.getByRole("region", { name: "连接 Cata" })).toBeVisible();

  const account = await localBackend.get<{
    authenticated: boolean;
    access: "signedOut" | "inviteRequired" | "active";
  }>("/v1/account/status");

  expect(account).toMatchObject({ authenticated: false, access: "signedOut" });
});
