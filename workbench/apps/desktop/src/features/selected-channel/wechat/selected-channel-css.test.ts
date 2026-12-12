import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(process.cwd(), "src/features/selected-channel/selected-channel.css"),
  "utf8",
) + [
  "wechat.css",
  "wechat-feed.css",
  "wechat-reader.css",
  "wechat-configuration.css",
].map((file) => readFileSync(
  resolve(process.cwd(), `src/features/selected-channel/wechat/${file}`),
  "utf8",
)).join("\n");
const titlebarCssPath = resolve(
  process.cwd(),
  "src/features/selected-channel/selected-channel-titlebar.css",
);
const titlebarCss = existsSync(titlebarCssPath)
  ? readFileSync(titlebarCssPath, "utf8")
  : "";
const source = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8");

describe("selected channel style ownership", () => {
  it("loads product and tab styles from their owning entry points", () => {
    expect(source("src/main.tsx")).not.toMatch(
      /selected-channel|followed-companies|wechat\.css|rss\.css/u,
    );
    expect(source("src/features/selected-channel/SelectedChannelFeature.tsx"))
      .toContain('import "./selected-channel.css"');
    expect(source("src/features/selected-channel/SelectedChannelFeature.tsx"))
      .toContain('import "./selected-channel-titlebar.css"');
    expect(source("src/features/selected-channel/wechat/WechatChannelPage.tsx"))
      .toContain('import "./wechat.css"');
    expect(source("src/features/selected-channel/rss/RssChannelPage.tsx"))
      .toContain('import "./rss.css"');
    expect(source("src/features/selected-channel/followed-companies/FollowedCompaniesPage.tsx"))
      .toContain('import "./followed-companies.css"');
  });

  it("does not own shared shell button styles", () => {
    expect(css).not.toMatch(/(?:^|\n)\.danger-button\s*\{/u);
  });

  it("contains no retired WeChat live-update notice implementation", () => {
    const page = source("src/features/selected-channel/wechat/WechatChannelPage.tsx");
    expect(page).not.toContain("WechatNoticeBanner");
    expect(page).not.toContain("wechat-notice");
    for (const file of ["WechatNoticeBanner.tsx", "wechat-notice.ts", "wechat-notice.test.ts"]) {
      expect(existsSync(resolve(
        process.cwd(),
        `src/features/selected-channel/wechat/${file}`,
      )), file).toBe(false);
    }
    expect(css).not.toMatch(/\.wechat-notice-|wechat-notice-scroll/u);
  });

  it("keeps every manually maintained selected-channel stylesheet below 1000 lines", () => {
    for (const file of [
      "src/features/selected-channel/selected-channel.css",
      "src/features/selected-channel/selected-channel-titlebar.css",
      "src/features/selected-channel/followed-companies/followed-companies.css",
      "src/features/selected-channel/rss/rss.css",
      "src/features/selected-channel/wechat/wechat.css",
      "src/features/selected-channel/wechat/wechat-feed.css",
      "src/features/selected-channel/wechat/wechat-reader.css",
      "src/features/selected-channel/wechat/wechat-configuration.css",
    ]) {
      expect(source(file).split("\n").length, file).toBeLessThan(1000);
    }
  });
});

describe("selected channel modal hit testing", () => {
  it("keeps the configuration overlay and close button out of the window drag region", () => {
    expect(css).toMatch(/\.wechat-config-backdrop\s*\{[^}]*app-region:\s*no-drag/s);
    expect(css).toMatch(/\.wechat-config-close\s*\{[^}]*app-region:\s*no-drag/s);
  });

  it("owns one compact draggable titlebar with interactive controls", () => {
    expect(titlebarCss).toMatch(
      /\.selected-channel-titlebar\s*\{[^}]*min-height:\s*52px[^}]*app-region:\s*drag/s,
    );
    expect(titlebarCss).toMatch(
      /\.selected-channel-titlebar button\s*\{[^}]*app-region:\s*no-drag/s,
    );
    expect(titlebarCss).toMatch(
      /:root\[data-desktop-platform="darwin"\][^{]*\.is-rail-collapsed \.selected-channel-titlebar/s,
    );
    expect(titlebarCss).toMatch(/\.selected-channel-tabs\s*\{[^}]*gap:\s*\d+px/s);
  });

  it("keeps retained tab panels inside the existing flex and scroll boundary", () => {
    expect(css).toMatch(
      /\.selected-channel-tabpanel\s*\{[^}]*display:\s*flex[^}]*flex:\s*1[^}]*min-height:\s*0/s,
    );
    expect(css).toMatch(
      /\.selected-channel-tabpanel\[hidden\]\s*\{[^}]*display:\s*none/s,
    );
  });

  it("reserves unmounted account-grid height without a visual loader", () => {
    const rule = css.match(/\.wechat-account-grid-placeholder\s*\{([^}]*)\}/s)?.[1] ?? "";
    expect(rule).not.toBe("");
    expect(rule).not.toMatch(/background|border|animation|content/);
  });
});
