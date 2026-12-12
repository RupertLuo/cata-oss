/**
 * 证明：CSS 唯一 owner、Feature/global import 边界及本地 import 可解析。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：只读生产源码由各 CSS owner 维护，无共享写入。
 * 触发：CSS 拆分、迁移或入口 import 变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/test/frontend-architecture-css-ownership.test.ts
 * 不证明：真实样式几何、组件交互或美术尺寸。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  cssSources,
  importedSpecifiers,
  productionSources,
  source,
  workspacePath,
} from "./frontend-architecture-test-support";
import { readCssEntry } from "./read-css-entry";

const CSS_MANIFESTS = [
  "src/features/shell/WorkbenchShell.css",
  "src/features/conversation/ConversationWorkspace.css",
] as const;
const UNIQUE_CSS_OWNERS = {
  ".cata-office-editor-preview": "src/platform/CataOfficeEditorPreview.css",
  ".send-button": "src/features/composer/Composer.css",
  ".artifact-empty-message": "src/features/artifacts/artifacts.css",
  ".native-webview-viewport": "src/platform/NativeWebviewSurface.css",
  ".qcc-login-viewport": "src/platform/QccLoginSurface.css",
  ".catalyst-app": "src/features/shell/WorkbenchShell.css",
  ".shell-workspace": "src/features/shell/WorkbenchShell.css",
  ".desktop-update-": "src/features/shell/DesktopUpdateTag.css",
  ".product-feature-boundary": "src/features/shell/ProductFeatureBoundary.css",
  ".product-back-button": "src/features/shell/ProductFeatureBoundary.css",
  ".cx-": "src/features/conversation/activity/activity.css",
  ".conversation-navigator-count":
    "src/features/conversation/ConversationNavigator.css",
  ".generated-image-": "src/features/conversation/GeneratedImagePreview.css",
  ".user-message-attachment":
    "src/features/conversation/UserMessageAttachments.css",
  ".composer-toolbar": "src/features/composer/Composer.css",
  ".scroll-to-latest": "src/features/conversation/ConversationWorkspace.css",
  ".transfer-station": "src/features/transfer-station/transfer-station.css",
} as const;
const ALLOWED_GLOBAL_CSS_IMPORTS = [
  "./styles/tokens.css",
  "./styles/base.css",
  "./ui/overlay/overlay.css",
  "./styles/catalyst-skin.css",
  "katex/dist/katex.min.css",
] as const;
const FEATURE_CSS_ENTRIES = {
  "src/features/account/AccountGate.tsx": "./account.css",
  "src/features/integrations/IntegrationsPage.tsx": "./integrations.css",
  "src/features/settings/SettingsPage.tsx": "./settings.css",
  "src/features/automations/AutomationsPage.tsx": "./automations.css",
  "src/features/launchers/LauncherPage.tsx": "./launchers.css",
  "src/features/shell/WorkbenchShell.tsx": "./WorkbenchShell.css",
  "src/features/conversation/ConversationWorkspace.tsx": "./ConversationWorkspace.css",
  "src/features/transfer-station/TransferStation.tsx": "./transfer-station.css",
} as const;

describe("Workbench frontend CSS ownership", () => {
  it("keeps transfer sources and the station presentation on semantic boundaries", () => {
    const trigger = source("src/features/transfer-station/TransferStationTrigger.tsx");
    expect(trigger).toContain("../../ui/components/glass-icons");

    expect(
      [...productionSources(), ...cssSources()]
        .filter((file) => readFileSync(file, "utf8").includes("catalyst-glass-icon__back"))
        .map(workspacePath)
        .sort(),
    ).toEqual([
      "src/ui/components/glass-icons/GlassIcons.css",
      "src/ui/components/glass-icons/GlassIcons.tsx",
    ]);
  });

  it("keeps global CSS imports on an exact ratchet", () => {
    expect(
      importedSpecifiers(resolve(process.cwd(), "src/main.tsx"))
        .filter((specifier) => specifier.endsWith(".css")),
    ).toEqual([...ALLOWED_GLOBAL_CSS_IMPORTS]);
  });

  it("loads Feature CSS from Feature entries instead of the global renderer entry", () => {
    for (const [entry, stylesheet] of Object.entries(FEATURE_CSS_ENTRIES)) {
      expect(importedSpecifiers(resolve(process.cwd(), entry)), entry).toContain(stylesheet);
    }
  });

  it("keeps every local CSS manifest import resolvable", () => {
    for (const manifest of CSS_MANIFESTS) {
      expect(() => readCssEntry(resolve(process.cwd(), manifest))).not.toThrow();
      for (const importedPath of localCssImports(manifest)) {
        expect(
          existsSync(importedPath),
          `${workspacePath(importedPath)} imported by ${manifest} must exist`,
        ).toBe(true);
      }
    }
  });

  it("keeps migrated selector prefixes with their verified owners", () => {
    const cssFiles = cssSources();

    for (const [prefix, owner] of Object.entries(UNIQUE_CSS_OWNERS)) {
      expect(
        cssFiles
          .filter((file) => definesUnscopedRule(readFileSync(file, "utf8"), prefix))
          .map(workspacePath)
          .sort(),
        `${prefix} must only be defined by ${owner}`,
      ).toEqual([owner]);
    }

    // The component owns its unscoped root rule; feature ancestors may adapt its layout.
    expect(
      cssFiles
        .filter((file) => /^\s*\.new-task-welcome\s*\{/m.test(readFileSync(file, "utf8")))
        .map(workspacePath)
        .sort(),
      "the unscoped new-task welcome rule must stay with its component owner",
    ).toEqual(["src/features/conversation/NewTaskWelcome.css"]);

    // Same rule for file links: how the link looks is the component's, how long it may run
    // inside a given surface is that surface's (ConversationItem.css truncates it in prose).
    expect(
      cssFiles
        .filter((file) => /^\s*\.message-file-link\s*\{/m.test(readFileSync(file, "utf8")))
        .map(workspacePath)
        .sort(),
      "the unscoped file link rule must stay with its component owner",
    ).toEqual(["src/features/common/markdown-presentation.css"]);
  });
});

function localCssImports(manifest: string): string[] {
  const manifestPath = resolve(process.cwd(), manifest);
  const directory = dirname(manifestPath);

  return [...source(manifest).matchAll(/@import\s+"([^"]+)"\s*;/g)].map(
    ([, specifier]) => resolve(directory, specifier),
  );
}

/**
 * A prefix is "defined" where a rule head starts with it, which is the duplicate-owner accident
 * worth blocking: two files setting the same base rule, so editing one silently loses to the other.
 * An ancestor-scoped rule such as `.message-body .message-file-link` only adapts the component
 * inside one context and is the documented way features compose, so it is not a second owner.
 */
function definesUnscopedRule(contents: string, prefix: string): boolean {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*${escaped}[^{}]*\\{`, "m").test(contents);
}
