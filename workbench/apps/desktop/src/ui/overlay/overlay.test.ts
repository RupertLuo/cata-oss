/**
 * 证明：根隔离、浮层相对层级及 lifecycle/reduced-motion 约束。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：测试拥有 jsdom style，仅清理带本测试标记的节点，断言失败也回收。
 * 触发：overlay CSS、根隔离或动效生命周期变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/ui/overlay/overlay.test.ts
 * 不证明：真实遮挡/碰撞几何、全局 CSS import 登记或固定 z-index 数值。
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

afterEach(() => {
  document.head.querySelectorAll("style[data-overlay-test]").forEach((style) => style.remove());
});

describe("Cata overlay foundation", () => {
  it("isolates the renderer root and respects overlay lifecycle and reduced motion", () => {
    const baseCss = read("src/styles/base.css");
    const overlayCss = read("src/ui/overlay/overlay.css");

    expect(baseCss).toMatch(/#root\s*\{[^}]*isolation:\s*isolate/s);
    expect(overlayCss).toContain("[data-catalyst-dialog-viewport]");
    expect(overlayCss).toContain("[data-catalyst-dialog-popup]");
    expect(overlayCss).toContain("[data-catalyst-menu-popup]");
    expect(overlayCss).toContain("[data-starting-style]");
    expect(overlayCss).toContain("[data-ending-style]");
    expect(overlayCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(overlayCss).not.toContain("@keyframes cx-dropdown-in");
  });

  it("keeps dialog-contained floating surfaces above the dialog layer", () => {
    const style = document.createElement("style");
    style.dataset.overlayTest = "";
    style.textContent = read("src/ui/overlay/overlay.css");
    document.head.append(style);

    const rootStyle = [...(style.sheet?.cssRules ?? [])]
      .find((rule) => "selectorText" in rule && rule.selectorText === ":root") as
        | CSSStyleRule
        | undefined;
    expect(rootStyle).toBeDefined();
    if (!rootStyle) throw new Error("overlay root rule unavailable");
    const dialog = Number(rootStyle.style.getPropertyValue("--catalyst-z-dialog"));
    const popover = Number(rootStyle.style.getPropertyValue("--catalyst-z-popover"));
    const menu = Number(rootStyle.style.getPropertyValue("--catalyst-z-menu"));
    const tooltip = Number(rootStyle.style.getPropertyValue("--catalyst-z-tooltip"));

    expect(dialog).toBeGreaterThan(0);
    expect(popover).toBeGreaterThan(dialog);
    expect(menu).toBeGreaterThan(popover);
    expect(tooltip).toBeGreaterThan(menu);
  });
});

function read(path: string): string {
  const absolutePath = resolve(process.cwd(), path);
  return existsSync(absolutePath) ? readFileSync(absolutePath, "utf8") : "";
}
