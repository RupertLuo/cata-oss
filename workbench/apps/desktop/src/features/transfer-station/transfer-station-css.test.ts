/**
 * 证明：中转站 reduced-motion、语义对比色与旧覆盖层退役。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：transfer-station owner 的 CSS 只读快照，无共享写入。
 * 触发：中转站 trigger 样式或动效变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/transfer-station/transfer-station-css.test.ts
 * 不证明：真实拖放接纳、真实对比度或精确尺寸/缩放比例。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(process.cwd(), "src/features/transfer-station/transfer-station.css"),
  "utf8",
);

describe("transfer station trigger CSS", () => {
  it("removes legacy visual acceptance overlays", () => {
    expect(css).not.toContain(".transfer-station-drop-target");
    expect(css).not.toContain(".transfer-station-accepting");
  });

  it("disables trigger transitions for reduced motion", () => {
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.transfer-station-trigger[\s\S]*transition:\s*none;/,
    );
  });

  it("uses the adaptive contrast glyph token", () => {
    expect(css).toMatch(
      /\.transfer-station-trigger\s*\{[^}]*color:\s*var\(--cw-accent-contrast\);/s,
    );
  });
});
