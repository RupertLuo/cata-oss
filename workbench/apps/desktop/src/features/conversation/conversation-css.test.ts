/**
 * 证明：会话内容 containment、窄窗口可用性与浮层/动效约束。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：会话及 Composer CSS 由各组件拥有；测试只读并解析 import。
 * 触发：会话/Composer CSS、浮层接线，或 composer-input-height 的视口上限比例变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/conversation/conversation-css.test.ts
 * 不证明：真实浏览器几何、跨进程交互或 CSS owner 登记。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO } from "../composer/composer-input-height";
import { readCssEntry } from "../../test/read-css-entry";

describe("conversation feature CSS", () => {
  it("uses the dark Shiki token palette for the Cata dark theme", () => {
    const css = readCssEntry(
      resolve(process.cwd(), "src/features/conversation/ConversationTimeline.css"),
    );

    expect(css).toMatch(
      /:root\[data-theme="catalyst-dark"\][\s\S]*color:\s*var\(--shiki-dark\)/s,
    );
    expect(css).not.toContain('data-theme="night"');
  });

  it("keeps the permission capsule neutral while retaining an amber shield", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/composer/Composer.css"));

    expect(css).toMatch(
      /\.approval-chip\s*\{[^}]*color:\s*var\(--cw-text-muted\)[^}]*border:\s*1px solid var\(--cw-border-strong\)[^}]*background:\s*var\(--cw-surface-subtle\)/s,
    );
    expect(css).toMatch(
      /\.approval-chip:hover,[\s\S]*\.approval-chip\[aria-expanded="true"\]\s*\{[^}]*color:\s*var\(--cw-text\)[^}]*background:\s*var\(--cw-surface-muted\)/s,
    );
    expect(css).toMatch(/\.approval-chip svg\s*\{[^}]*color:\s*var\(--cw-warning\)/s);
    expect(css).not.toMatch(
      /\.approval-chip\s*\{[^}]*background:\s*color-mix\([^}]*var\(--cw-warning\)/s,
    );
  });

  it("allows the Skill picker menu to escape the Composer boundary", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));
    const source = readFileSync(
      resolve(process.cwd(), "src/features/composer/SkillPicker.tsx"),
      "utf8",
    );

    expect(css).toMatch(/\.composer\s*\{[^}]*overflow:\s*visible/s);
    expect(source).toContain("<CatalystPopover.Portal>");
    expect(source).toContain("<CatalystPopover.Positioner");
    expect(css).not.toMatch(/\.skill-picker-menu\s*\{[^}]*position:\s*absolute/s);
  });

  it("keeps the Skill picker heading visible while its options scroll", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /\.skill-picker-menu\s*\{[^}]*max-height:\s*min\(320px,\s*calc\(100vh - 120px\)\)/s,
    );
    expect(css).toMatch(/\.skill-picker-menu\s*\{[^}]*overflow-y:\s*auto/s);
    expect(css).toMatch(/\.skill-picker-header\s*\{[^}]*position:\s*sticky/s);
    expect(css).toMatch(
      /\.skill-picker-header\s*\{[^}]*top:\s*-7px/s,
    );
    expect(css).toMatch(
      /\.skill-picker-header\s*\{[^}]*background:\s*color-mix\([^}]*var\(--cw-surface-elevated\)/s,
    );
  });

  it("contains long Markdown content inside the adaptive chat column", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.message-body\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(css).toMatch(/\.message-body pre\s*\{[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.message-body pre\s*\{[^}]*white-space:\s*pre-wrap/s);
    expect(css).toMatch(/\.message-body table\s*\{[^}]*overflow-x:\s*auto/s);
  });

  it("presents agent Markdown tables as restrained responsive report tables", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /\.markdown-table-shell\s*\{[^}]*overflow-x:\s*auto[^}]*background:\s*var\(--cw-surface-subtle\)/s,
    );
    expect(css).toMatch(
      /:root\[data-theme\^="catalyst"\] \.markdown-table-shell\s*\{[^}]*border:\s*1px solid var\(--cw-border\)/s,
    );
    expect(css).toMatch(
      /\.markdown-table-shell table\s*\{[^}]*display:\s*table[^}]*min-width:\s*max-content[^}]*border-spacing:\s*0/s,
    );
    expect(css).toMatch(
      /\.markdown-table-shell th\s*\{[^}]*background:\s*var\(--cw-surface-subtle\)/s,
    );
    expect(css).toMatch(
      /\.markdown-table-shell :is\(th, td\)\s*\{[^}]*padding:\s*10px 14px[^}]*text-align:\s*left/s,
    );
    expect(css).toMatch(
      /\.markdown-table-shell tbody tr:not\(:last-child\) td\s*\{[^}]*border-bottom:\s*1px solid var\(--cw-border\)/s,
    );
  });

  it("aligns assistant messages, tool calls, and artifacts to the chat column", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));
    const activityCss = readCssEntry(
      resolve(process.cwd(), "src/features/conversation/activity/activity.css"),
    );

    expect(css).toMatch(/\.message-agentMessage \.message-body\s*\{[^}]*width:\s*100%/s);
    expect(activityCss).toMatch(/\.cx-row\s*\{[^}]*width:\s*100%/s);
    expect(css).toMatch(/\.turn-artifacts\s*\{[^}]*width:\s*100%/s);
  });

  it("removes card chrome only from main-chat agent responses", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /\.conversation-timeline\.is-main-chat \.message-agentMessage \.message-body\s*\{[^}]*padding:\s*0[^}]*border:\s*0[^}]*border-radius:\s*0/s,
    );
    expect(css).not.toMatch(
      /\.side-conversation-panel[^}]*\.message-agentMessage \.message-body\s*\{[^}]*border:\s*0/s,
    );
  });

  it("scopes technical-document Markdown styles to the main timeline", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.conversation-timeline\.is-main-chat \.main-chat-rich-text h2\s*\{/s);
    expect(css).toMatch(/\.conversation-timeline\.is-main-chat \.main-chat-note\s*\{/s);
    expect(css).toMatch(/\.conversation-timeline\.is-main-chat \.main-chat-code-block\s*\{/s);
    expect(css).not.toMatch(/\.side-conversation-panel \.main-chat-rich-text/s);
    expect(css).toMatch(/\.conversation-timeline\.is-main-chat\s+\.is-streaming-response\s+\.message-body::after/s);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.is-streaming-response\s+\.message-body::after/s,
    );
  });

  it("anchors user attachments and their controls to the right edge", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.user-message-inputs\s*\{[^}]*justify-self:\s*end/s);
    expect(css).toMatch(/\.user-message-contexts\s*\{[^}]*justify-content:\s*flex-end/s);
    expect(css).toMatch(/\.user-message-attachments\s*\{[^}]*justify-self:\s*end/s);
    expect(css).toMatch(
      /\.user-message-attachments\.is-image-only\s*\{[^}]*grid-template-columns:\s*1fr/s,
    );
    expect(css).toMatch(/\.attachment-expand-button\s*\{[^}]*justify-self:\s*end/s);
  });

  it("uses theme tokens for readable attachment cards in night mode", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /\.user-message-attachment-card\s*\{[^}]*background:\s*var\(--cw-surface-elevated\)[^}]*border:\s*1px solid var\(--cw-border\)[^}]*color:\s*var\(--cw-text\)/s,
    );
    expect(css).toMatch(
      /\.attachment-card-icon\s*\{[^}]*background:\s*var\(--cw-surface-muted\)/s,
    );
    expect(css).toMatch(
      /\.user-message-attachment-card:not\(\.is-image\) \.attachment-card-copy strong\s*\{[^}]*color:\s*var\(--cw-text\)/s,
    );
    expect(css).toMatch(
      /\.user-message-attachment-card:not\(\.is-image\) \.attachment-card-copy small\s*\{[^}]*color:\s*var\(--cw-text-muted\)/s,
    );
    expect(css).not.toMatch(
      /\.user-message-attachment-card\s*\{[^}]*var\(--surface-raised/s,
    );
  });

  it("contains every image caption overlay inside its attachment card", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /(?:^|\n)\.user-message-attachment-card\.is-image\s*\{[^}]*position:\s*relative/s,
    );
    expect(css).toMatch(
      /\.user-message-attachment-card\.is-image > img \+ \.attachment-card-copy\s*\{[^}]*position:\s*absolute/s,
    );
    expect(css).toMatch(/\.attachment-image-number\s*\{[^}]*position:\s*absolute/s);
  });

  it("keeps the annotation canvas aligned over its source image", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.image-annotation-backdrop\s*\{[^}]*position:\s*fixed/s);
    expect(css).toMatch(/\.image-annotation-canvas-wrap\s*\{[^}]*position:\s*relative/s);
    expect(css).toMatch(
      /\.image-annotation-canvas-wrap > canvas\s*\{[^}]*position:\s*absolute[^}]*touch-action:\s*none/s,
    );
  });

  it("respects reduced motion for generated-image progress and previews", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).not.toMatch(/\.image-generation-placeholder\s*\{/);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.image-generation-icon/,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.generated-image-preview img/,
    );
  });

  it("renders process and tool activity as borderless inline disclosures", () => {
    const css = readCssEntry(
      resolve(process.cwd(), "src/features/conversation/activity/activity.css"),
    );

    expect(css).toMatch(
      /\.cx-row\s*\{[^}]*border:\s*0[^}]*background:\s*transparent/s,
    );
    expect(css).toMatch(
      /\.cx-event__body\s*\{[^}]*border-left:\s*2px solid var\(--cx-line\)/s,
    );
    expect(css).toMatch(
      /\.cx-tool__body\s*\{[^}]*border-left:\s*2px solid var\(--cx-line\)/s,
    );
    expect(css).toMatch(
      /\.cx-chips > span\s*\{[^}]*background:\s*var\(--cw-surface-subtle/,
    );
    expect(css).not.toContain(".native-tool-card");
    expect(css).not.toContain(".work-process-section");
  });

  it("renders approvals as a compact borderless responsive confirmation", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(
      /\.approval-interaction\s*\{[^}]*display:\s*grid[^}]*border:\s*0[^}]*box-shadow:\s*none/s,
    );
    expect(css).toMatch(
      /\.approval-detail\s*\{[^}]*border-left:\s*1px solid var\(--cw-border\)/s,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*760px\)[\s\S]*\.approval-actions\s*\{[^}]*grid-column:\s*2/s,
    );
  });

  it("keeps the reconnect notice off the danger palette, with only the counter in amber", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    const notice = /\.turn-retry-notice\s*\{([^}]*)\}/s.exec(css)?.[1] ?? "";
    expect(notice).not.toBe("");
    // A retry in flight is not a failure. Red here makes every network blip look like a crash.
    expect(notice).not.toMatch(/--cw-danger/);
    expect(notice).toMatch(/color:\s*var\(--cw-text-muted\)/);

    // Only the attempt counter draws the eye — that is the part that tells you whether this is one
    // blip or a run heading for exhaustion.
    expect(css).toMatch(/\.turn-retry-count\s*\{[^}]*color:\s*var\(--cw-warning\)/s);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.turn-retry-spinner/s,
    );
  });

  it("animates only the current process indicator and honors accessibility preferences", () => {
    const css = readCssEntry(
      resolve(process.cwd(), "src/features/conversation/activity/activity.css"),
    );

    expect(css).toMatch(/\.cx-shimmer\s*\{[^}]*animation:\s*cx-shimmer/s);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.cx-shimmer/s,
    );
  });

  it("keeps model and reasoning controls inside a narrow Composer toolbar", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.conversation-workspace\s*\{[^}]*container-name:\s*conversation-workspace[^}]*container-type:\s*inline-size/s);
    expect(css).toMatch(/\.composer-spacer\s*\{[^}]*min-width:\s*0/s);
    expect(css).not.toMatch(/\.composer-spacer\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/\.model-selection\s*\{[^}]*max-width:\s*min\(/s);
    expect(css).toMatch(/\.model-capsule\s*\{[^}]*display:\s*inline-flex/s);
    expect(css).toMatch(/\.model-trigger\s*\{[^}]*display:\s*inline-flex/s);
    expect(css).toMatch(/\.reasoning-segments\s*\{[^}]*display:\s*inline-flex/s);
    expect(css).toMatch(/\.send-button\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(css).toMatch(/\.composer-context\s*\{[^}]*border-top:\s*1px solid var\(--cw-border\)/s);
    // 工具栏量自己的宽度，而不是整个工作区：两者差着 dock 与 composer 的内边距。
    expect(css).toMatch(
      /\.composer-toolbar\s*\{[^}]*container:\s*composer-toolbar \/ inline-size/s,
    );
    // 放不下时折行，绝不把发送按钮挤出可点范围。
    expect(css).toMatch(/\.composer-toolbar\s*\{[^}]*flex-wrap:\s*wrap/s);
    // 一级收缩：次要入口收成图标，含 Composer 之外的数据源与模板入口。
    expect(css).toMatch(
      /@container\s+composer-toolbar\s*\(max-width:\s*620px\)[\s\S]*\.permission-picker \.composer-control-pill[\s\S]*width:\s*32px/s,
    );
    expect(css).toMatch(
      /@container\s+composer-toolbar\s*\(max-width:\s*620px\)[\s\S]*\.task-sources__label,[\s\S]*display:\s*none/s,
    );
    // 二级收缩：模型名最后才收，它是这条工具栏上唯一影响成本的信息。
    expect(css).toMatch(
      /@container\s+composer-toolbar\s*\(max-width:\s*480px\)[\s\S]*\.model-trigger strong[\s\S]*display:\s*none/s,
    );
  });

  it("keeps the empty workspace compact without scrolling its title away", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.conversation-workspace\.is-empty \.conversation-stage\s*\{[^}]*overflow:\s*hidden/s);
    expect(css).toMatch(/@media\s*\(max-height:\s*720px\)[\s\S]*\.new-task-welcome[\s\S]*transform:\s*none/s);
  });

  it("styles radio menu rows through the Base UI RadioGroup wrapper", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.model-menu \[role="menuitemradio"\]\s*\{/s);
    expect(css).toMatch(/\.reasoning-menu \[role="menuitemradio"\]\s*\{/s);
    expect(css).toMatch(/\.placement-picker-menu \[role\^="menuitem"\]\s*,/s);
    expect(css).not.toMatch(/\.model-menu > \[role="menuitemradio"\]/s);
    expect(css).not.toMatch(/\.reasoning-menu > \[role="menuitemradio"\]/s);
  });

  it("keeps portaled model menus above clipped surfaces", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));
    const source = readFileSync(
      resolve(process.cwd(), "src/features/composer/ModelReasoningControls.tsx"),
      "utf8",
    );

    expect(source.match(/<CatalystMenu\.Portal>/g)).toHaveLength(2);
    expect(source.match(/<CatalystMenu\.Positioner/g)).toHaveLength(2);
    expect(css).not.toMatch(/\.model-menu,\s*\.reasoning-menu\s*\{[^}]*position:\s*fixed/s);
  });

  it("keeps task navigation in toolbar flow with semantic theme tokens", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/conversation/ConversationWorkspace.css"));

    expect(css).toMatch(/\.conversation-navigator\s*\{[^}]*display:\s*inline-flex/s);
    expect(css).not.toMatch(/\.conversation-navigator\s*\{[^}]*(?:position:\s*(?:absolute|fixed)|top:)/s);
    expect(css).toMatch(/\.conversation-navigator-button:focus-visible\s*\{[^}]*--cw-focus-ring/s);
    expect(css).toMatch(/\.message-userMessage\.is-navigation-target\s*\{[^}]*--cw-accent-soft/s);
  });
  // 静态核对，不是行为证明：jsdom 不实现 field-sizing，输入区实际能否随文字增高、
  // 是否停在视口上限，只能由真实 Chromium 验证。这里只锁住两件可陈述的事：
  // 增高开关还在，且样式表的上限与 TS 常量没有各自漂移。
  it("declares the growth switch and the same viewport cap as the height module", () => {
    const css = readCssEntry(
      resolve(process.cwd(), "src/features/composer/Composer.css"),
    );

    expect(css).toMatch(/\.composer textarea\s*\{[^}]*field-sizing:\s*content/s);
    expect(css).toMatch(
      new RegExp(
        `\\.composer\\s*\\{[^}]*--composer-input-max:\\s*${COMPOSER_INPUT_HEIGHT_VIEWPORT_RATIO * 100}vh`,
        "s",
      ),
    );
  });
});
