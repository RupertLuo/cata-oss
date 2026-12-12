import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

describe("conversation workspace layout containment", () => {
  it("bounds the conversation surface and both nested docked mains", () => {
    const paneCss = source("src/features/shell/MainConversationPane.css");
    const layoutCss = source("src/features/shell/ConversationWorkspaceLayout.css");

    expect(paneCss).toMatch(/\.conversation-surface\s*\{[^}]*overflow:\s*hidden/s);
    expect(layoutCss).toMatch(
      /\.conversation-workspace-layout\s*>\s*\.catalyst-docked-main[^{]*\{[^}]*display:\s*flex[^}]*overflow:\s*hidden/s,
    );
    expect(layoutCss).toMatch(
      /\.conversation-workspace-working-region\s*>\s*\.catalyst-docked-main[^{]*\{[^}]*display:\s*flex[^}]*overflow:\s*hidden/s,
    );
    expect(layoutCss).toMatch(
      /\.conversation-workspace-main\s*\{[^}]*display:\s*flex[^}]*overflow:\s*hidden/s,
    );
  });

  it("reserves readable chat width while docked panels are open", () => {
    const layoutCss = source("src/features/shell/ConversationWorkspaceLayout.css");

    expect(layoutCss).toMatch(/--conversation-chat-min-width:\s*360px/);
    expect(layoutCss).toMatch(
      /\.conversation-workspace-working-region\s*>\s*\.catalyst-docked-main[^{]*\{[^}]*min-width:\s*var\(--conversation-chat-min-width\)/s,
    );
    expect(layoutCss).toMatch(
      /\.conversation-workspace-working-region\s*>\s*\.catalyst-docked-side-panel[^{]*\{[^}]*max-width:\s*calc\(100%\s*-\s*var\(--conversation-chat-min-width\)\)/s,
    );
  });
});
