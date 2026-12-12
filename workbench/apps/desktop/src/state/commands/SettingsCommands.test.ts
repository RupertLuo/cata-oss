import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AccountSnapshot,
  RuntimeDiagnosticResource,
  SettingsResource,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { LocalApiError } from "../../local-backend/local-api-error";
import { appearanceHostBridge } from "../../platform/appearance-host";
import { createWorkbenchStore } from "../workbench-store";
import { MutationCoordinator } from "./mutation-coordinator";
import { SettingsCommands } from "./SettingsCommands";

const active = {
  authenticated: true,
  access: "active" as const,
  capabilities: [],
} satisfies AccountSnapshot;

const settings = {
  revision: 2,
  appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
  privacy: { showReasoning: true },
  permissions: {
    approvalPolicy: "onRequest" as const,
    sandbox: "workspaceWrite" as const,
  },
} satisfies SettingsResource;

afterEach(() => vi.restoreAllMocks());

describe("SettingsCommands", () => {
  it("reuses an uncertain settings ID only for the same intent", async () => {
    const updateSettings = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce(settings);
    const { commands } = setup({ updateSettings });
    const first = request();
    const changed = {
      ...first,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
    };

    await expect(commands.updateSettings(first)).rejects.toThrow("uncertain");
    await expect(commands.updateSettings(first)).rejects.toThrow("uncertain");
    await commands.updateSettings(changed);

    expect(updateSettings.mock.calls.map((call) => call[1])).toEqual([
      "settings-1",
      "settings-1",
      "settings-2",
    ]);
  });

  it("keeps only the latest diagnostics response", async () => {
    const older = deferred<RuntimeDiagnosticResource>();
    const newer = diagnostics("arm64");
    const readRuntimeDiagnostics = vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(newer);
    const { commands, store } = setup({ readRuntimeDiagnostics });

    const stale = commands.refreshRuntimeDiagnostics();
    await commands.refreshRuntimeDiagnostics();
    older.reject(new Error("old failure"));
    await expect(stale).rejects.toThrow("old failure");

    expect(store.getState()).toMatchObject({
      runtimeDiagnostics: newer,
      runtimeDiagnosticsFailure: null,
      refreshingRuntimeDiagnostics: false,
    });
  });

  it("reloads authoritative settings after a revision conflict", async () => {
    const authoritative = {
      ...settings,
      revision: 3,
      appearance: {
        theme: "catalyst-dark" as const,
        language: "en-US" as const,
      },
    };
    const readSettings = vi.fn(async () => authoritative);
    const updateSettings = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "settings_revision_conflict",
        message: "conflict",
      });
    });
    const { commands, store } = setup({ readSettings, updateSettings });

    await expect(commands.updateSettings(request())).rejects.toMatchObject({
      code: "settings_revision_conflict",
    });

    expect(readSettings).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({
      settings: authoritative,
      settingsFailure: {
        status: 409,
        code: "settings_revision_conflict",
        message: "conflict",
      },
      savingSettings: false,
    });
    expect(document.documentElement.dataset.theme).toBe("catalyst-dark");
    expect(document.documentElement.lang).toBe("en-US");
  });

  it("does not let an older settings response replace newer authority", async () => {
    const pending = deferred<SettingsResource>();
    const { commands, store } = setup({
      updateSettings: vi.fn(() => pending.promise),
    });
    const newer = { ...settings, revision: 4 };
    const save = commands.updateSettings(request());
    store.setState({ settings: newer });

    pending.resolve({ ...settings, revision: 2 });
    await save;

    expect(store.getState().settings).toBe(newer);
    expect(store.getState().savingSettings).toBe(false);
  });

  it("clears its owned diagnostics failure on invalidation", async () => {
    const failure = new LocalApiError(503, {
      code: "diagnostics_failed",
      message: "Diagnostics failed.",
    });
    const { commands, store } = setup({
      readRuntimeDiagnostics: vi.fn(async () => { throw failure; }),
    });
    await expect(commands.refreshRuntimeDiagnostics()).rejects.toBe(failure);
    expect(store.getState().runtimeDiagnosticsFailure?.code)
      .toBe("diagnostics_failed");

    commands.invalidate();
    expect(store.getState().runtimeDiagnosticsFailure).toBeNull();
  });

  it("does not let a successful save clear a newer settings failure", async () => {
    const pending = deferred<SettingsResource>();
    const { commands, store } = setup({
      updateSettings: vi.fn(() => pending.promise),
    });
    const save = commands.updateSettings(request());
    const newerFailure = new LocalApiError(503, {
      code: "settings_appearance_host_failed",
      message: "Appearance host failed.",
    });
    store.setState({ settingsFailure: newerFailure });

    pending.resolve(settings);
    await save;

    expect(store.getState().settingsFailure).toBe(newerFailure);
  });

  it("rechecks save ownership after applying appearance", async () => {
    const appearance = deferred<void>();
    vi.spyOn(appearanceHostBridge, "setTheme").mockReturnValue(appearance.promise);
    const { commands, store } = setup({
      updateSettings: vi.fn(async () => settings),
    });
    const save = commands.updateSettings(request());
    await vi.waitFor(() => expect(appearanceHostBridge.setTheme).toHaveBeenCalledOnce());
    const newer = { ...settings, revision: 5 };
    const newerFailure = new LocalApiError(503, {
      code: "new_settings_failure",
      message: "New settings failed.",
    });
    commands.invalidate();
    expect(store.getState().savingSettings).toBe(false);
    store.setState({ settings: newer, settingsFailure: newerFailure });

    const staleAppearanceFailure = new LocalApiError(503, {
      code: "old_appearance_failed",
      message: "Old appearance failed.",
    });
    appearance.reject(staleAppearanceFailure);
    await expect(save).resolves.toBe(settings);

    expect(store.getState().settings).toBe(newer);
    expect(store.getState().settingsFailure).toBe(newerFailure);
  });

  it("does not let an older read awaiting appearance clear a newer read failure", async () => {
    const olderAppearance = deferred<void>();
    const newerFailure = new LocalApiError(503, {
      code: "new_settings_read_failed",
      message: "New settings read failed.",
    });
    vi.spyOn(appearanceHostBridge, "setTheme")
      .mockReturnValueOnce(olderAppearance.promise)
      .mockRejectedValueOnce(newerFailure);
    const readSettings = vi.fn()
      .mockResolvedValueOnce({ ...settings, revision: 2 })
      .mockResolvedValueOnce({ ...settings, revision: 3 });
    const { commands, store } = setup({ readSettings });
    const original = store.getState().settings;

    const older = commands.refreshSettings();
    await vi.waitFor(() => expect(appearanceHostBridge.setTheme).toHaveBeenCalledOnce());
    const newer = commands.refreshSettings();
    expect(appearanceHostBridge.setTheme).toHaveBeenCalledOnce();
    olderAppearance.resolve(undefined);
    await older;
    await expect(newer).rejects.toBe(newerFailure);

    expect(store.getState().settings).toBe(original);
    expect(store.getState().settingsFailure?.code).toBe("new_settings_read_failed");
  });

  it("serializes overlapping settings event appearance while a save is pending", async () => {
    const pendingSave = deferred<SettingsResource>();
    const olderAppearance = deferred<void>();
    const newerFailure = new LocalApiError(503, {
      code: "new_event_appearance_failed",
      message: "New event appearance failed.",
    });
    vi.spyOn(appearanceHostBridge, "setTheme")
      .mockReturnValueOnce(olderAppearance.promise)
      .mockRejectedValueOnce(newerFailure);
    const { commands, store } = setup({
      updateSettings: vi.fn(() => pendingSave.promise),
    });
    void commands.updateSettings(request());
    const revision2 = { ...settings, revision: 2 };
    const revision3 = {
      ...settings,
      revision: 3,
      appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
    };

    store.setState({ settings: revision2 });
    commands.acceptAppliedEvents([settingsEvent(2, revision2)]);
    await vi.waitFor(() => expect(appearanceHostBridge.setTheme).toHaveBeenCalledTimes(1));
    store.setState({ settings: revision3 });
    commands.acceptAppliedEvents([settingsEvent(3, revision3)]);
    expect(appearanceHostBridge.setTheme).toHaveBeenCalledTimes(1);

    olderAppearance.resolve(undefined);
    await vi.waitFor(() => expect(appearanceHostBridge.setTheme).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      expect(store.getState().settingsFailure?.code)
        .toBe("new_event_appearance_failed");
    });
    expect(document.documentElement.dataset.theme).toBe("catalyst-dark");
    expect(document.documentElement.lang).toBe("en-US");
  });

  it("discards deferred settings and diagnostics after invalidation", async () => {
    const pendingSettings = deferred<SettingsResource>();
    const pendingDiagnostics = deferred<RuntimeDiagnosticResource>();
    const { commands, store } = setup({
      readSettings: vi.fn(() => pendingSettings.promise),
      readRuntimeDiagnostics: vi.fn(() => pendingDiagnostics.promise),
    });
    const settingsRead = commands.refreshSettings();
    const diagnosticsRead = commands.refreshRuntimeDiagnostics();

    store.setState({
      account: {
        authenticated: false,
        access: "signedOut",
        capabilities: [],
      },
      settings: null,
      runtimeDiagnostics: null,
      refreshingRuntimeDiagnostics: false,
    });
    commands.invalidate();
    pendingSettings.resolve({ ...settings, revision: 9 });
    pendingDiagnostics.resolve(diagnostics("arm64"));
    await Promise.all([settingsRead, diagnosticsRead]);

    expect(store.getState().settings).toBeNull();
    expect(store.getState().runtimeDiagnostics).toBeNull();
    expect(store.getState().refreshingRuntimeDiagnostics).toBe(false);
  });

  it("keeps only the newest catalog refresh", async () => {
    const stale = deferred<ReturnType<typeof catalog>>();
    const listProviders = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(catalog("new"));
    const { commands, store } = setup({ listProviders });

    const first = commands.refreshCatalog();
    await commands.refreshCatalog();
    stale.resolve(catalog("stale"));
    await first;

    expect(store.getState().selectedModelId).toBe("new/model");
    expect(store.getState().providerCatalog).toEqual(catalog("new"));
  });

  it("uses a fresh ID for a new secret and retains an uncertain delete ID", async () => {
    const storeCredential = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce({ status: "verified" as const });
    const deleteCredential = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce({ deleted: true });
    const { commands } = setup({ storeCredential, deleteCredential });

    await expect(commands.storeCredential("deepseek", "first")).rejects.toThrow();
    await commands.storeCredential("deepseek", "second");
    await expect(commands.deleteCredential("deepseek")).rejects.toThrow();
    await commands.deleteCredential("deepseek");

    expect(storeCredential.mock.calls.map((call) => call[2])).toEqual([
      "credential-store-1",
      "credential-store-2",
    ]);
    expect(deleteCredential.mock.calls.map((call) => call[1])).toEqual([
      "credential-delete-3",
      "credential-delete-3",
    ]);
  });

  it("invalidates retained Credential IDs when authority changes", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce({ status: "verified" as const });
    const { commands, store } = setup({ revalidateCredential });

    await expect(commands.revalidateCredential("deepseek")).rejects.toThrow();
    store.setState({ serviceInstanceId: "service-2" });
    commands.invalidate();
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map((call) => call[1])).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-2",
    ]);
  });

  it("does not commit an older direct account mutation response", async () => {
    const login = vi.fn(async () => ({
      authenticated: true,
      access: "active" as const,
      accountEpoch: 1,
      authoritySource: "live" as const,
      accountId: "account-a",
      capabilities: [],
    }));
    const { commands, store } = setup({ login });
    store.setState({
      account: {
        authenticated: true,
        access: "active",
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "account-b",
        capabilities: [],
      },
    });

    await expect(commands.login({ email: "a@example.com", password: "secret" }))
      .rejects.toMatchObject({ code: "response_contract_invalid" });
    expect(store.getState().account.accountId).toBe("account-b");
    expect(store.getState().account.accountEpoch).toBe(2);
  });

  it("retains an uncertain recovery request ID without committing account authority", async () => {
    const passwordResetComplete = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce(undefined);
    const { commands, store } = setup({ passwordResetComplete });
    const before = store.getState().account;
    const request = {
      email: "user@example.com",
      otp: "123456",
      password: "replacement-secret",
    };

    await expect(commands.passwordResetComplete(request)).rejects.toThrow("uncertain");
    await commands.passwordResetComplete(request);

    expect(passwordResetComplete.mock.calls.map((call) => call[1])).toEqual([
      "password-reset-complete-1",
      "password-reset-complete-1",
    ]);
    expect(store.getState().account).toBe(before);
  });

  it("invalidates retained Credential IDs after a successful store", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce({ status: "verified" as const });
    const storeCredential = vi.fn(async () => ({
      status: "verified" as const,
    }));
    const { commands } = setup({ revalidateCredential, storeCredential });

    await expect(commands.revalidateCredential("deepseek")).rejects.toThrow();
    await commands.storeCredential("deepseek", "replacement");
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map((call) => call[1])).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-3",
    ]);
  });

  it("invalidates retained Credential IDs when Provider status changes", async () => {
    const revalidateCredential = vi.fn()
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockResolvedValueOnce({ status: "verified" as const });
    const listCredentials = vi.fn(async () => ({
      data: [credential("verified")],
    }));
    const { commands, store } = setup({
      revalidateCredential,
      listCredentials,
    });
    store.setState({ credentials: [credential("missing")] });

    await expect(commands.revalidateCredential("deepseek")).rejects.toThrow();
    await commands.refreshCatalog();
    await commands.revalidateCredential("deepseek");

    expect(revalidateCredential.mock.calls.map((call) => call[1])).toEqual([
      "credential-revalidate-1",
      "credential-revalidate-2",
    ]);
  });

  it("refreshes catalog and settings for an authoritative account event", async () => {
    const listProviders = vi.fn(async () => catalog("event"));
    const readSettings = vi.fn(async () => ({ ...settings, revision: 8 }));
    const { commands, store } = setup({ listProviders, readSettings });
    store.setState({ account: { ...active, user: accountUser("new-user") } });
    commands.invalidate();

    commands.acceptAppliedEvents([accountEvent()]);

    await vi.waitFor(() => {
      expect(store.getState()).toMatchObject({
        selectedModelId: "event/model",
        settings: { revision: 8 },
      });
    });
  });

  it.each(["expired", "revoked", "switching"] as const)(
    "returns the %s Product Account state without committing the facade boundary",
    async (access) => {
      const account: AccountSnapshot = {
        authenticated: false,
        access,
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "fixture-account",
        capabilities: [],
      };
      const { commands, store } = setup({ logout: vi.fn(async () => account) });

      const result = await commands.logout();

      expect(result).toEqual(account);
      expect(store.getState()).toMatchObject({ account: active, rootState: "ready" });
    },
  );
});

function setup(overrides: Partial<LocalApiClient>) {
  const store = createWorkbenchStore();
  store.setState({
    account: active,
    rootState: "ready",
    serviceInstanceId: "service-1",
    settings: { ...settings, revision: 1 },
  });
  let sequence = 0;
  const requestId = (prefix: string) => `${prefix}-${++sequence}`;
  const client = {
    listProviders: vi.fn(async () => ({
      defaultModel: null,
      modelProviders: [],
      searchServices: [],
    })),
    listCredentials: vi.fn(async () => ({ data: [] })),
    readSettings: vi.fn(async () => settings),
    ...overrides,
  } as unknown as LocalApiClient;
  const commands = new SettingsCommands({
    client,
    mutations: new MutationCoordinator(store, requestId),
    requestId,
    store,
  });
  return { commands, store };
}

function request() {
  return {
    expectedRevision: 1,
    appearance: settings.appearance,
    privacy: settings.privacy,
    permissions: settings.permissions,
    confirmDangerousAccess: false,
  };
}

function diagnostics(
  architecture: "x64" | "arm64",
): RuntimeDiagnosticResource {
  return {
    runtime: "catalyst-app-server",
    apiVersion: "v1",
    privateProtocolVersion: 36,
    productState: "ready",
    platform: "windows",
    architecture,
    checks: [
      { id: "localApi", status: "pass", code: "local_api_ready" },
      {
        id: "privateProtocol",
        status: "pass",
        code: "private_protocol_ready",
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function settingsEvent(revision: number, payload: SettingsResource) {
  return {
    serviceInstanceId: "service-1",
    sequence: revision,
    revision,
    kind: "settings.updated" as const,
    payload,
  };
}

function catalog(providerId: string) {
  return {
    defaultModel: `${providerId}/model`,
    modelProviders: [{
      id: providerId,
      displayName: providerId,
      selectable: true,
      credentialStatus: "verified" as const,
      models: [{
        id: `${providerId}/model`,
        displayName: `${providerId} model`,
        reserved: false,
      }],
    }],
    searchServices: [],
  };
}

function credential(status: "missing" | "verified") {
  return {
    providerId: "deepseek",
    displayName: "DeepSeek",
    group: "modelProviders" as const,
    environmentVariable: "CATALYST_DEEPSEEK_API_KEY",
    status,
  };
}

function accountEvent() {
  return {
    serviceInstanceId: "service-1",
    sequence: 1,
    revision: 2,
    kind: "account.updated" as const,
    payload: { ...active, user: accountUser("new-user") },
  };
}

function accountUser(id: string) {
  return {
    id,
    email: `${id}@example.com`,
    name: id,
    role: "user" as const,
  };
}
