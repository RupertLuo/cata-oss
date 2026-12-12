/**
 * 证明：Composer 输入区高度偏好的取值范围、视口上限与持久化读写。
 * 类别：核心回归（Renderer state/commands）。
 * Fixture owner / 隔离：本文件拥有 localStorage 与手工视口高度；每例清空存储。
 * 触发：高度偏好模块、存储键或视口上限比例变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/composer/composer-input-height.test.ts
 * 不证明：真实拖拽几何、CSS 增高行为或组件接线。
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO,
  DEFAULT_COMPOSER_INPUT_HEIGHT,
  MAX_COMPOSER_INPUT_HEIGHT,
  MIN_COMPOSER_INPUT_HEIGHT,
  clearStoredComposerInputHeight,
  composerInputHeightLimit,
  normalizeComposerInputHeight,
  readStoredComposerInputHeight,
  storeComposerInputHeight,
} from "./composer-input-height";

const STORAGE_KEY = "catalyst.composer.input-height.v1";

afterEach(() => localStorage.clear());

describe("composer input height preference", () => {
  it("reports no preference when none was stored or the stored value is junk", () => {
    expect(readStoredComposerInputHeight()).toBeNull();

    localStorage.setItem(STORAGE_KEY, "not-a-number");
    expect(readStoredComposerInputHeight()).toBeNull();
  });

  it("clamps persisted heights to the supported range", () => {
    localStorage.setItem(STORAGE_KEY, "10");
    expect(readStoredComposerInputHeight()).toBe(MIN_COMPOSER_INPUT_HEIGHT);

    localStorage.setItem(STORAGE_KEY, "4000");
    expect(readStoredComposerInputHeight()).toBe(MAX_COMPOSER_INPUT_HEIGHT);
  });

  it("restores an in-range height", () => {
    localStorage.setItem(STORAGE_KEY, "318");

    expect(readStoredComposerInputHeight()).toBe(318);
  });

  it("stores a rounded and clamped height", () => {
    expect(storeComposerInputHeight(319.6)).toBe(320);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("320");

    expect(storeComposerInputHeight(4000)).toBe(MAX_COMPOSER_INPUT_HEIGHT);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(
      String(MAX_COMPOSER_INPUT_HEIGHT),
    );
  });

  it("drops the stored height so the surface default applies again", () => {
    storeComposerInputHeight(300);

    clearStoredComposerInputHeight();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(readStoredComposerInputHeight()).toBeNull();
  });

  it("limits a drag to the viewport ratio the stylesheet caps growth at", () => {
    expect(composerInputHeightLimit(1000)).toBe(
      Math.round(1000 * COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO),
    );
    // A short window must never push the limit under the single-row minimum.
    expect(composerInputHeightLimit(50)).toBe(MIN_COMPOSER_INPUT_HEIGHT);
    // A tall external display must still reach the full ratio: the absolute
    // maximum only guards the stored value and may not cap a real window.
    expect(composerInputHeightLimit(1440)).toBe(864);
    // Only an implausible viewport meets the absolute maximum.
    expect(composerInputHeightLimit(40000)).toBe(MAX_COMPOSER_INPUT_HEIGHT);
  });

  it("keeps a height inside the range regardless of input shape", () => {
    expect(normalizeComposerInputHeight(Number.NaN)).toBe(
      DEFAULT_COMPOSER_INPUT_HEIGHT,
    );
    expect(normalizeComposerInputHeight(-10)).toBe(MIN_COMPOSER_INPUT_HEIGHT);
    expect(normalizeComposerInputHeight(200.4)).toBe(200);
  });
});
