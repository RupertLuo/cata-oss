import type { Page } from "@playwright/test";

import type { LocalBackendTestClient } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

test("settings and diagnostics survive a real Local Backend restart", async ({
  localBackend,
  page,
}) => {
  const initial = await readSettings(localBackend);
  const expected = {
    appearance: {
      theme: initial.appearance.theme === "dark" ? "light" : "dark",
      language: initial.appearance.language === "en-US" ? "zh-CN" : "en-US",
    },
    privacy: { showReasoning: !initial.privacy.showReasoning },
    permissions: {
      approvalPolicy: initial.permissions.approvalPolicy === "never" ? "onRequest" : "never",
      sandbox: initial.permissions.sandbox === "readOnly" ? "workspaceWrite" : "readOnly",
    },
  } as const;

  try {
    await page.getByRole("button", { name: "设置" }).click();
    const settings = page.getByRole("region", { name: "设置" });
    await expect(settings).toBeVisible();
    await settings.getByRole("combobox", { name: "主题" }).selectOption(expected.appearance.theme);
    await settings.getByRole("combobox", { name: "语言" }).selectOption(expected.appearance.language);
    await settings.getByRole("checkbox", { name: "显示推理过程" })
      .setChecked(expected.privacy.showReasoning);
    await settings.getByRole("combobox", { name: "默认审批策略" })
      .selectOption(expected.permissions.approvalPolicy);
    await settings.getByRole("combobox", { name: "默认权限范围" })
      .selectOption(expected.permissions.sandbox);
    await settings.getByRole("button", { name: "保存设置" }).click();

    await expect.poll(async () => withoutRevision(await readSettings(localBackend))).toEqual(expected);
    await expect(settings.getByRole("button", { name: "保存设置" })).toBeDisabled();
    await assertDiagnosticsAreCurated(localBackend);

    await shutdownLocalBackend(page);
    await page.reload();
    await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
    expect(withoutRevision(await readSettings(localBackend))).toEqual(expected);

    await page.getByRole("button", { name: "设置" }).click();
    const restored = page.getByRole("region", { name: "设置" });
    await expect(restored.getByRole("combobox", { name: "主题" }))
      .toHaveValue(expected.appearance.theme);
    await expect(restored.getByRole("combobox", { name: "语言" }))
      .toHaveValue(expected.appearance.language);
    await expect(restored.getByRole("checkbox", { name: "显示推理过程" }))
      .toBeChecked({ checked: expected.privacy.showReasoning });
    await expect(restored.getByRole("combobox", { name: "默认审批策略" }))
      .toHaveValue(expected.permissions.approvalPolicy);
    await expect(restored.getByRole("combobox", { name: "默认权限范围" }))
      .toHaveValue(expected.permissions.sandbox);
    await assertDiagnosticsAreCurated(localBackend);
  } finally {
    const current = await readSettings(localBackend);
    await localBackend.post("/v1/settings", {
      expectedRevision: current.revision,
      appearance: initial.appearance,
      privacy: initial.privacy,
      permissions: initial.permissions,
      confirmDangerousAccess: initial.permissions.sandbox === "dangerFullAccess",
    });
  }
});

interface SettingsResource {
  revision: number;
  appearance: { theme: "system" | "light" | "dark"; language: "zh-CN" | "en-US" };
  privacy: { showReasoning: boolean };
  permissions: {
    approvalPolicy: "untrusted" | "onRequest" | "never";
    sandbox: "readOnly" | "workspaceWrite" | "dangerFullAccess";
  };
}

function withoutRevision(settings: SettingsResource) {
  return {
    appearance: settings.appearance,
    privacy: settings.privacy,
    permissions: settings.permissions,
  };
}

async function readSettings(localBackend: LocalBackendTestClient): Promise<SettingsResource> {
  return localBackend.get("/v1/settings");
}

async function assertDiagnosticsAreCurated(localBackend: LocalBackendTestClient): Promise<void> {
  const diagnostics = await localBackend.get<Record<string, unknown>>("/v1/settings/runtime");
  expect(Object.keys(diagnostics).sort()).toEqual([
    "apiVersion",
    "architecture",
    "checks",
    "platform",
    "privateProtocolVersion",
    "productState",
    "runtime",
  ]);
  expect(JSON.stringify(diagnostics)).not.toMatch(
    /authorization|bearer|capabilityToken|credential|environment|\\Users\\|\/Users\//i,
  );
  expect(diagnostics.checks).toEqual(expect.any(Array));
}

async function shutdownLocalBackend(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.catalystDesktop.shutdownLocalBackend();
  });
}
