import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import {
  bindingSourcesContaining,
  featureBridgeSources,
  featureCycles,
  importersUnder,
  isPathWithin,
  isTestSupportSource,
  source,
  unreachableProductionSources,
} from "./frontend-architecture-test-support";

const ALLOWED_REVERSE_FEATURE_IMPORTERS = [] as const;
const ALLOWED_FEATURE_APP_IMPORTERS = [] as const;
const ALLOWED_FEATURE_CYCLES = [] as const;

const PRODUCTION_ENTRIES = ["src/main.tsx", "src/docx-render.ts"] as const;
const SHELL_VIEW_HOST_FILES = [
  "src/features/shell/WorkbenchShell.tsx",
  "src/features/shell/WorkbenchViewHost.tsx",
  "src/features/shell/MainConversationPane.tsx",
  "src/features/shell/ConversationMainRegion.tsx",
] as const;
const ALLOWED_FULL_STATE_SHELL_FILES = [] as const;

describe("Workbench frontend architecture boundaries", () => {
  it("handles Windows source-root containment without sibling-prefix leaks", () => {
    expect(isPathWithin(
      String.raw`C:\repo\src`,
      String.raw`C:\repo\src\features\shell.ts`,
      win32,
    )).toBe(true);
    expect(isPathWithin(
      String.raw`C:\repo\src`,
      String.raw`C:\repo\src-old\shell.ts`,
      win32,
    )).toBe(false);
  });

  it("handles POSIX source-root containment without parent traversal", () => {
    expect(isPathWithin(
      "/repo/src",
      "/repo/src/features/shell.ts",
      posix,
    )).toBe(true);
    expect(isPathWithin(
      "/repo/src",
      "/repo/shared/shell.ts",
      posix,
    )).toBe(false);
  });

  it("keeps the Electron bridge behind app/session and platform", () => {
    expect(featureBridgeSources()).toEqual([]);
  });

  it("keeps feature production code away from WorkbenchCommands", () => {
    expect(
      importersUnder("src/features/", "/state/commands/WorkbenchCommands"),
    ).toEqual([]);
    expect(importersUnder("src/features/", "/state/commands/index")).toEqual([]);
  });

  it("keeps feature code away from the Local API client implementation", () => {
    expect(
      importersUnder("src/features/", "/local-backend/local-api-client"),
    ).toEqual([]);
  });

  it("keeps UI independent from app, shell, and feature composition", () => {
    expect(importersUnder("src/ui/", "/app/")).toEqual([]);
  });

  it("keeps state and local-backend independent from Feature presentation", () => {
    expect(importersUnder("src/state/", "/features/")).toEqual([
      ...ALLOWED_REVERSE_FEATURE_IMPORTERS,
    ]);
    expect(importersUnder("src/local-backend/", "/features/")).toEqual([]);
  });

  it("keeps frame batching independent from recovery and domain state owners", () => {
    const queue = "src/state/commands/EventFrameQueue.ts";
    for (const owner of [
      "EventSyncCoordinator",
      "RuntimeCommands",
      "WorkbenchCommands",
      "workbench-store",
      "event-reducer",
      "local-api-client",
      "/features/",
    ]) {
      expect(importersUnder(queue, owner), owner).toEqual([]);
    }
  });

  it("keeps Feature bindings independent from app session", () => {
    expect(importersUnder("src/features/", "/app/")).toEqual([
      ...ALLOWED_FEATURE_APP_IMPORTERS,
    ]);
    expect(bindingSourcesContaining("WorkbenchSession")).toEqual([]);
  });

  it("keeps transfer sources and the station presentation on semantic boundaries", () => {
    for (const sourceFeature of [
      "src/features/selected-channel/",
      "src/features/research-repository/",
      "src/features/artifacts/",
    ]) {
      expect(importersUnder(sourceFeature, "/state/transfer-station")).toEqual([]);
      expect(importersUnder(sourceFeature, "/local-backend/local-api-client")).toEqual([]);
    }
  });

  it("keeps the Feature graph acyclic", () => {
    expect(featureCycles()).toEqual(ALLOWED_FEATURE_CYCLES);
  });

  it("keeps production modules reachable from a declared renderer entry", () => {
    expect(unreachableProductionSources(PRODUCTION_ENTRIES)).toEqual([]);
  });

  it("keeps benchmark support out of production layers", () => {
    for (const layer of ["app", "features", "state", "local-backend", "platform", "ui"]) {
      const productionImporters = importersUnder(`src/${layer}/`, "/test/")
        .filter((file) => !isTestSupportSource(file));
      expect(productionImporters, layer).toEqual([]);
    }
  });

  it("keeps full Workbench state out of Shell and View hosts", () => {
    expect(
      SHELL_VIEW_HOST_FILES
        .filter((path) => source(path).includes("WorkbenchState")),
    ).toEqual([...ALLOWED_FULL_STATE_SHELL_FILES]);
    for (const path of SHELL_VIEW_HOST_FILES) {
      expect(source(path), path).not.toContain("selectReadyModel");
      expect(source(path), path).not.toContain("selectComposerModels");
    }
  });

  it("keeps App and Shell on their composition boundaries", () => {
    expect(source("src/app/App.tsx")).not.toContain("WorkbenchActions");
    expect(source("src/app/App.tsx")).not.toContain("runtime.commands.");
    expect(source("src/features/shell/WorkbenchShell.tsx"))
      .not.toContain("WorkbenchCommands");
  });

  it("keeps explorer and preview in independent feature boundaries", () => {
    expect(source("src/features/side-panel/AuxiliaryContentPanel.tsx"))
      .not.toContain("FileExplorer");
    expect(source("src/features/files/WorkspaceExplorerPanel.tsx"))
      .not.toContain("DocumentPreview");
    expect(source("src/features/shell/MainConversationPane.tsx"))
      .not.toContain("filePagesByRoot");
    expect(source("src/features/shell/MainConversationPane.tsx"))
      .not.toMatch(/<ConversationWorkspace(?:\s|>)/);
    expect(source("src/features/shell/MainConversationPane.tsx"))
      .toContain("<ConversationMainRegion");
    expect(source("src/features/shell/ConversationMainRegion.tsx"))
      .toContain("<ConversationWorkspace");
    expect(source("src/features/shell/ConversationMainRegion.tsx"))
      .not.toContain("WorkspaceExplorerPanel");
  });

});
