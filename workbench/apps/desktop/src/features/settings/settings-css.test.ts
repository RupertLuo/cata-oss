/**
 * 证明：禁用主按钮仍保持可辨识的样式约束。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：settings owner 的 CSS 只读快照，无共享写入。
 * 触发：settings 禁用操作样式变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/settings/settings-css.test.ts
 * 不证明：按钮实际禁用行为、真实对比度或操作排列美术。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/features/settings/settings.css"), "utf8");

describe("settings CSS", () => {
  it("keeps disabled primary actions visually dark", () => {
    expect(css).toMatch(
      /\.settings-primary-button:disabled\s*\{[^}]*opacity:\s*1/s,
    );
  });
});
