// Boundary: Renderer tests for visible data-location and legacy-migration settings controls.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  dataRoot,
  hasDataMigrationSupport,
  migration,
} from "../../platform/data-migration";
import { LocalApiError } from "../../local-backend/local-api-error";
import { DataMigrationSettings } from "./DataMigrationSettings";

let recordDiagnostic: ReturnType<typeof vi.fn>;
let dataRootProgressListener: ((payload: { step: string; detail: string | null }) => void) | null;

vi.mock("../../platform/data-migration", () => ({
  hasDataMigrationSupport: vi.fn(),
  dataRoot: {
    get: vi.fn(),
    pick: vi.fn(),
    set: vi.fn(),
    clear: vi.fn(),
    relaunch: vi.fn(),
    onProgress: vi.fn(),
  },
  migration: {
    detect: vi.fn(),
    run: vi.fn(),
    describeDeletion: vi.fn(),
    deleteLegacy: vi.fn(),
    onProgress: vi.fn(() => vi.fn()),
  },
  formatBytes: (bytes: number) => `${bytes} B`,
}));

beforeEach(() => {
  recordDiagnostic = vi.fn(async () => undefined);
  dataRootProgressListener = null;
  vi.stubGlobal("catalystDesktop", { diagnostics: { record: recordDiagnostic } });
  vi.mocked(hasDataMigrationSupport).mockReturnValue(true);
  vi.mocked(dataRoot.onProgress).mockImplementation((listener) => {
    dataRootProgressListener = listener;
    return vi.fn();
  });
  mockReadyMigrationState();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("DataMigrationSettings", () => {
  it("does not start migration effects when the desktop capability is unavailable", () => {
    vi.mocked(hasDataMigrationSupport).mockReturnValue(false);

    const { container } = render(<DataMigrationSettings />);

    expect(container).toBeEmptyDOMElement();
    expect(dataRoot.get).not.toHaveBeenCalled();
    expect(migration.detect).not.toHaveBeenCalled();
  });

  it("reads the data root first and hides migration surfaces for an environment-managed root", async () => {
    let resolveRoot!: (value: Awaited<ReturnType<typeof dataRoot.get>>) => void;
    vi.mocked(dataRoot.get).mockReturnValue(new Promise((resolve) => {
      resolveRoot = resolve;
    }));

    render(<DataMigrationSettings />);

    expect(dataRoot.get).toHaveBeenCalledOnce();
    expect(migration.detect).not.toHaveBeenCalled();

    await act(async () => resolveRoot({
      root: "/managed-data",
      defaultRoot: "/default-data",
      source: "env",
      warning: { kind: "pointer-unreadable" },
      isCustom: true,
      relocation: {
        status: "pending",
        targetRoot: "/failed-relocation",
        failureCode: null,
      },
    }));

    expect(await screen.findByText("/managed-data")).toBeVisible();
    expect(migration.detect).not.toHaveBeenCalled();
    expect(screen.queryByText(/数据目录记录无法读取/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/数据目录迁移已安排/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更改位置并迁移数据" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复默认位置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "从旧版 Catalyst 迁移" })).not.toBeInTheDocument();
  });

  it("shows the exact structured failure when initial migration status cannot be read", async () => {
    vi.mocked(dataRoot.get).mockRejectedValue(new LocalApiError(503, {
      code: "data_root_unavailable",
      message: "The Cata data root is unavailable.",
      action: "Reconnect the storage device and retry.",
      retryable: true,
      diagnostic: {
        source: "electron",
        rawCode: "ENOENT",
        rawMessage: "the configured data root is offline",
        rawAction: null,
      },
    }));
    vi.mocked(migration.detect).mockResolvedValue({
      status: "ok",
      legacyRoot: "/legacy-data",
      targetRoot: "/new-data",
      report: {
        root: "/legacy-data",
        exists: false,
        hasNewFormat: false,
        hasOldFormat: false,
        newFormatPresent: [],
        preservedNewFormatPresent: [],
        oldFormat: {},
        chat: null,
      },
      alreadyMigrated: false,
      manifest: null,
    });

    render(<DataMigrationSettings />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", "data_root_unavailable");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("the configured data root is offline");
  });

  it("shows intent scheduling progress and a next-start relocation action", async () => {
    let finishRelocation!: (value: Awaited<ReturnType<typeof dataRoot.set>>) => void;
    vi.mocked(dataRoot.pick).mockResolvedValue("/moved-data");
    vi.mocked(dataRoot.set).mockReturnValue(new Promise((resolve) => {
      finishRelocation = resolve;
    }));

    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");
    fireEvent.click(screen.getByRole("button", { name: "更改位置并迁移数据" }));

    const progress = await screen.findByRole("progressbar", { name: "个人数据迁移进度" });
    expect(progress).toBeVisible();
    expect(screen.getByText("正在准备迁移个人数据…")).toBeVisible();

    act(() => dataRootProgressListener?.({ step: "scheduling-relocation", detail: null }));
    expect(screen.getByText("正在登记安全迁移…")).toBeVisible();

    await act(async () => finishRelocation({
      status: "ok",
      root: "/moved-data",
      restartRequired: true,
      relocationStatus: "pending",
    }));

    expect(screen.queryByRole("progressbar", { name: "个人数据迁移进度" }))
      .not.toBeInTheDocument();
    expect(screen.getByText("个人数据迁移已安排")).toBeVisible();
    expect(screen.getByText("/moved-data")).toBeVisible();
    expect(screen.getByRole("button", { name: "立即重启" })).toBeVisible();
  });

  it("shows a failed next-start relocation while keeping the old root visible", async () => {
    vi.mocked(dataRoot.get).mockResolvedValue({
      root: "/old-data",
      defaultRoot: "/old-data",
      source: "default",
      warning: null,
      isCustom: false,
      relocation: {
        status: "failed",
        targetRoot: "/new-data",
        failureCode: "data_root_relocation_incomplete",
      },
    });

    render(<DataMigrationSettings />);

    expect(await screen.findByText("/old-data")).toBeVisible();
    expect(screen.getByText(/数据目录迁移未完成/u)).toBeVisible();
    expect(screen.getByText(/仍使用原目录/u)).toBeVisible();
  });

  it.each([
    {
      name: "setting a new data root",
      expected: "无法启用所选数据目录。",
      configure: () => {
        vi.mocked(dataRoot.pick).mockResolvedValue("/offline-data");
        vi.mocked(dataRoot.set).mockResolvedValue(nativeFailure("data_root_set_failed") as never);
      },
      click: async () => screen.getByRole("button", { name: "更改位置并迁移数据" }).click(),
    },
    {
      name: "restoring the default data root",
      expected: "无法恢复默认数据目录。",
      configure: () => {
        mockReadyMigrationState({ isCustom: true });
        vi.mocked(dataRoot.clear).mockResolvedValue(nativeFailure("data_root_clear_failed") as never);
      },
      click: async () => screen.getByRole("button", { name: "恢复默认位置" }).click(),
    },
    {
      name: "running migration",
      expected: "旧版 Catalyst 数据迁移失败。",
      configure: () => {
        mockReadyMigrationState({ legacyExists: true });
        vi.mocked(migration.run).mockResolvedValue(nativeFailure("migration_copy_failed") as never);
      },
      click: async () => screen.getByRole("button", { name: "开始迁移" }).click(),
    },
    {
      name: "deleting legacy data",
      expected: "旧版 Catalyst 数据清理失败。",
      configure: () => {
        mockReadyMigrationState({ alreadyMigrated: true, legacyExists: true, reclaimSafe: true });
        vi.mocked(migration.describeDeletion).mockResolvedValue({
          status: "ok",
          root: "/legacy-data",
          bytes: 12,
          retired: [],
        });
        vi.mocked(migration.deleteLegacy).mockResolvedValue({
          ...nativeFailure("migration_delete_failed"),
          deleted: false,
          freedBytes: 0,
          reason: "permission_denied",
        } as never);
      },
      click: async () => {
        screen.getByRole("button", { name: "隔离旧数据…" }).click();
        await screen.findByRole("button", { name: "确认隔离" });
        screen.getByRole("button", { name: "确认隔离" }).click();
      },
    },
  ])("renders exact failed-union diagnostics when $name fails", async ({ configure, click, expected }) => {
    configure();
    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");

    await click();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-code", expect.stringMatching(/_failed$/));
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent("The storage operation failed exactly.");
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(
      "the storage device returned an exact host failure",
    );
    expect(recordDiagnostic).not.toHaveBeenCalled();
  });

  it("records an unowned native failed union exactly once in the renderer", async () => {
    vi.mocked(dataRoot.pick).mockResolvedValue("/offline-data");
    vi.mocked(dataRoot.set).mockResolvedValue({
      ...nativeFailure("data_root_set_failed"),
      diagnosticRecorded: undefined,
    } as never);
    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");

    screen.getByRole("button", { name: "更改位置并迁移数据" }).click();

    await screen.findByRole("alert");
    expect(recordDiagnostic).toHaveBeenCalledTimes(1);
    expect(recordDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      code: "data_root_set_failed",
      operation: "data-root.change",
    }));
  });

  it("keeps the completed migration action dark and aligns cleanup on the right", async () => {
    vi.mocked(dataRoot.get).mockResolvedValue({
      root: "/new-data",
      defaultRoot: "/new-data",
      source: "default",
      warning: null,
      isCustom: false,
      relocation: null,
    });
    vi.mocked(migration.detect).mockResolvedValue({
      status: "ok",
      legacyRoot: "/legacy-data",
      targetRoot: "/new-data",
      report: {
        root: "/legacy-data",
        exists: true,
        hasNewFormat: true,
        hasOldFormat: false,
        newFormatPresent: ["threads"],
        preservedNewFormatPresent: [],
        oldFormat: {},
        chat: null,
      },
      alreadyMigrated: true,
      manifest: reclaimSafeManifest() as never,
    });

    render(<DataMigrationSettings />);

    await waitFor(() => {
      expect(screen.getByText("该旧版数据已迁移完成。")).toBeVisible();
    });

    const start = screen.getByRole("button", { name: "开始迁移" });
    const cleanupButton = screen.getByRole("button", { name: "隔离旧数据…" });
    const actions = start.closest(".settings-migration-actions");

    expect(start).toBeDisabled();
    expect(start).toHaveClass("primary-button", "settings-primary-button");
    expect(cleanupButton).toHaveClass("primary-button");
    expect(actions).not.toBeNull();
    expect(within(actions as HTMLElement).getAllByRole("button")).toEqual([start, cleanupButton]);
  });

  it("shows an incomplete legacy import as retained source data and never offers cleanup", async () => {
    mockReadyMigrationState({ legacyExists: true });
    vi.mocked(migration.run).mockResolvedValue({
      status: "incomplete-import",
      report: {
        root: "/legacy-data",
        exists: true,
        hasNewFormat: false,
        hasOldFormat: true,
        newFormatPresent: [],
        preservedNewFormatPresent: ["Local Storage", "Partitions"],
        oldFormat: { agentSession: true },
        chat: null,
      },
      result: {
        relocated: [],
        chat: null,
        rollouts: null,
        targetConflicts: ["runtime/agent-home"],
        unmigratedItems: ["unknown-customer-domain.bin"],
      },
    } as never);

    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");
    fireEvent.click(screen.getByRole("button", { name: "开始迁移" }));

    expect(await screen.findByText(/迁移未完成，源数据已保留/u)).toBeVisible();
    expect(screen.getByText(/runtime\/agent-home/u)).toBeVisible();
    expect(screen.getByText(/unknown-customer-domain\.bin/u)).toBeVisible();
    expect(screen.getByText(/Chromium 数据域仍由运行中的旧版 profile 保留/u)).toBeVisible();
    expect(screen.getByText(/Local Storage、Partitions/u)).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "隔离旧数据…" })).not.toBeInTheDocument();
  });

  it("never offers isolation for a forged successful legacy v3 import", async () => {
    mockReadyMigrationState({ legacyExists: true });
    vi.mocked(migration.run).mockResolvedValue({
      status: "completed",
      report: {
        root: "/legacy-data",
        exists: true,
        hasNewFormat: true,
        hasOldFormat: false,
        newFormatPresent: ["transfer-station-v1"],
        preservedNewFormatPresent: [],
        oldFormat: {},
        chat: null,
      },
      result: {
        relocated: ["transfer-station-v1"],
        chat: null,
        rollouts: null,
        targetConflicts: [],
        unmigratedItems: [],
      },
      manifest: {
        version: 3,
        mode: "legacy-import",
        status: "completed",
        completeForRelocation: true,
        businessCompatibilityComplete: true,
        reclaimSafe: true,
      },
    } as never);

    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");
    fireEvent.click(screen.getByRole("button", { name: "开始迁移" }));

    expect(await screen.findByText("迁移完成")).toBeVisible();
    expect(screen.queryByRole("button", { name: "隔离旧数据…" })).not.toBeInTheDocument();
  });

  it.each([
    ["wrong mode", { ...reclaimSafeManifest(), mode: "legacy-import" }],
    ["incomplete status", { ...reclaimSafeManifest(), status: "incomplete" }],
    ["incomplete relocation", { ...reclaimSafeManifest(), completeForRelocation: false }],
    ["incomplete compatibility", {
      ...reclaimSafeManifest(),
      businessCompatibilityComplete: false,
    }],
    ["unsafe reclaim", { ...reclaimSafeManifest(), reclaimSafe: false }],
  ])("never offers isolation for a partial v2 receipt: %s", async (_label, manifest) => {
    mockReadyMigrationState({ alreadyMigrated: true, legacyExists: true });
    vi.mocked(migration.detect).mockResolvedValue({
      ...(await migration.detect()),
      manifest,
    } as never);

    render(<DataMigrationSettings />);

    await screen.findByText("该旧版数据已迁移完成。");
    expect(screen.queryByRole("button", { name: "隔离旧数据…" })).not.toBeInTheDocument();
  });

  it("explains retained Chromium domains for a Chromium-only source", async () => {
    mockReadyMigrationState({ legacyExists: true });
    vi.mocked(migration.run).mockResolvedValue({
      status: "incomplete-import",
      report: {
        root: "/legacy-data",
        exists: true,
        hasNewFormat: true,
        hasOldFormat: false,
        newFormatPresent: [],
        preservedNewFormatPresent: ["Local Storage"],
        oldFormat: {},
        chat: null,
      },
      result: {
        relocated: [],
        chat: null,
        rollouts: null,
        targetConflicts: [],
        unmigratedItems: [],
      },
      manifest: { version: 3, mode: "legacy-import", reclaimSafe: false },
    } as never);

    render(<DataMigrationSettings />);
    await screen.findByText("/new-data");
    fireEvent.click(screen.getByRole("button", { name: "开始迁移" }));

    expect(await screen.findByText(/Chromium 数据域仍由运行中的旧版 profile 保留/u))
      .toHaveTextContent("Local Storage");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "隔离旧数据…" })).not.toBeInTheDocument();
  });
});

function nativeFailure(code: string) {
  return {
    status: "failed" as const,
    code,
    diagnosticRecorded: true as const,
    message: "The storage operation failed exactly.",
    diagnostic: {
      source: "electron" as const,
      rawCode: "EHOSTDOWN",
      rawMessage: "the storage device returned an exact host failure",
      rawAction: "Reconnect the storage device.",
    },
  };
}

function mockReadyMigrationState({
  alreadyMigrated = false,
  isCustom = false,
  legacyExists = false,
  reclaimSafe = false,
}: {
  alreadyMigrated?: boolean;
  isCustom?: boolean;
  legacyExists?: boolean;
  reclaimSafe?: boolean;
} = {}) {
  vi.mocked(dataRoot.get).mockResolvedValue({
    root: "/new-data",
    defaultRoot: "/new-data",
    source: isCustom ? "pointer" : "default",
    warning: null,
    isCustom,
    relocation: null,
  });
  vi.mocked(dataRoot.pick).mockResolvedValue(null);
  vi.mocked(dataRoot.set).mockResolvedValue({
    status: "ok",
    root: "/new-data",
    restartRequired: true,
    relocationStatus: "pending",
  });
  vi.mocked(dataRoot.clear).mockResolvedValue({
    status: "ok",
    root: "/new-data",
    restartRequired: true,
    relocationStatus: "pending",
  });
  vi.mocked(migration.detect).mockResolvedValue({
    status: "ok",
    legacyRoot: "/legacy-data",
    targetRoot: "/new-data",
    report: {
      root: "/legacy-data",
      exists: legacyExists,
      hasNewFormat: legacyExists,
      hasOldFormat: false,
      newFormatPresent: legacyExists ? ["threads"] : [],
      preservedNewFormatPresent: [],
      oldFormat: {},
      chat: null,
    },
    alreadyMigrated,
    manifest: reclaimSafe ? reclaimSafeManifest() as never : null,
  });
}

function reclaimSafeManifest() {
  return {
    version: 2 as const,
    mode: "relocation" as const,
    status: "completed" as const,
    completeForRelocation: true,
    businessCompatibilityComplete: true,
    reclaimSafe: true,
  };
}
