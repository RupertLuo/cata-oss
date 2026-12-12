import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/features/selected-channel/rss/rss.css"), "utf8");
const readerCss = readFileSync(
  resolve(process.cwd(), "src/ui/patterns/reader/ReaderFrame.css"),
  "utf8",
);

describe("RSS reader layout", () => {
  it("fills the channel panel so the native webview receives visible bounds", () => {
    expect(readerCss).toMatch(
      /\.rss-embedded-reader\s*,\s*\.wechat-embedded-reader\s*\{[^}]*height:\s*100%/s,
    );
  });

  it("keeps All fixed while only dynamic categories scroll", () => {
    expect(css).toMatch(/\.rss-category-tabs\s*\{[^}]*overflow:\s*clip/s);
    expect(css).toMatch(/\.rss-category-viewport\s*\{[^}]*overflow-x:\s*auto/s);
    expect(css).toMatch(/\.rss-category-scroll-region\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.rss-category-scroll-control\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(css).toMatch(/\.rss-category-scroll-region\.can-scroll-before::before/s);
    expect(css).toMatch(/\.rss-category-scroll-region\.can-scroll-after::after/s);
  });

  it("keeps the region segment fixed beside a flexible industry viewport", () => {
    expect(css).toMatch(/\.rss-filter-bar\s*\{[^}]*display:\s*flex/s);
    expect(css).toMatch(/\.rss-source-group-filter\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(css).toMatch(/\.rss-filter-separator\s*\{[^}]*width:\s*1px/s);
    expect(css).toMatch(/\.rss-filter-bar > \.rss-category-tabs-root\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.rss-source-group-filter button:focus-visible/s);
    expect(css).not.toMatch(/content:\s*["']区域["']/);
  });
});
