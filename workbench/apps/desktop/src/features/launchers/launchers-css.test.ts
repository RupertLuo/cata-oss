/**
 * 证明：启动页 flex containment 与小窗口滚动退路。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：launcher owner 的 CSS 只读快照，无共享写入。
 * 触发：launcher 布局或响应式规则变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/launchers/launchers-css.test.ts
 * 不证明：真实窗口几何或颜色/装饰精确值。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/features/launchers/launchers.css"), "utf8");

describe("launcher feature CSS", () => {
  it("keeps the desktop launcher dense and preserves a small-window scroll fallback", () => {
    expect(css).toMatch(
      /\.launcher-page\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*overflow:\s*hidden/s,
    );
    expect(css).toMatch(
      /\.launcher-workspace\s*\{[^}]*flex:\s*1 1 auto[^}]*min-height:\s*0/s,
    );
    expect(css).toMatch(
      /@media \(max-width:\s*980px\), \(max-height:\s*760px\)[\s\S]*?\.launcher-page\s*\{[^}]*overflow:\s*auto/s,
    );
    expect(css).toMatch(
      /@media \(min-width:\s*981px\) and \(min-height:\s*761px\)[\s\S]*?\.launcher-ability-list\s*\{[^}]*align-content:\s*stretch[^}]*grid-template-rows:\s*repeat\(4,\s*minmax\(80px,\s*1fr\)\)[^}]*grid-auto-rows:\s*minmax\(80px,\s*1fr\)/s,
    );
    expect(css).not.toMatch(/\.launcher-ability-list\[data-item-count="1"\]/);
  });
});
