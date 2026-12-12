// Boundary: shared local-file link parsing tests.

import { describe, expect, it } from "vitest";

import {
  localFilePathFromHref,
  localFilePathsInMarkdown,
  normalizePathForMatch,
  repairLocalFileLinks,
} from "./file-link";

describe("localFilePathFromHref", () => {
  it("accepts absolute local paths the agent cites as deliverables", () => {
    expect(localFilePathFromHref("D:/work/光模块行业深度研究报告.docx"))
      .toBe("D:/work/光模块行业深度研究报告.docx");
    expect(localFilePathFromHref("C:\\Users\\kailu\\报告.xlsx"))
      .toBe("C:\\Users\\kailu\\报告.xlsx");
    expect(localFilePathFromHref("/Users/kellen/work/deck.pptx"))
      .toBe("/Users/kellen/work/deck.pptx");
    expect(localFilePathFromHref("\\\\server\\share\\memo.docx"))
      .toBe("\\\\server\\share\\memo.docx");
  });

  it("decodes the percent-encoding markdown applies to CJK targets", () => {
    // The host stats the literal string, so an encoded path would be a missing file.
    expect(localFilePathFromHref("D:/work/%E6%8A%A5%E5%91%8A.docx")).toBe("D:/work/报告.docx");
    expect(localFilePathFromHref("/Users/k/%E6%8A%A5%E5%91%8A.docx")).toBe("/Users/k/报告.docx");
    // A malformed escape must not throw; it falls through unchanged and is then rejected.
    expect(localFilePathFromHref("/a/%zz")).toBeNull();
  });

  it("drops the line citation suffix so the path still resolves", () => {
    expect(localFilePathFromHref("/repo/src/app.ts:42")).toBe("/repo/src/app.ts");
    expect(localFilePathFromHref("/repo/src/app.ts:42:7")).toBe("/repo/src/app.ts");
  });

  it("converts cross-platform file URLs into absolute local paths", () => {
    expect(localFilePathFromHref("file:///D:/work/%E4%BB%8A%E6%97%A5%20report.pptx"))
      .toBe("D:/work/今日 report.pptx");
    expect(localFilePathFromHref("file:///Users/kellen/work/report.pptx"))
      .toBe("/Users/kellen/work/report.pptx");
    expect(localFilePathFromHref("file://localhost/Users/kellen/work/report.pptx"))
      .toBe("/Users/kellen/work/report.pptx");
    expect(localFilePathFromHref("file://server/share/report.pptx"))
      .toBe("\\\\server\\share\\report.pptx");
  });

  it("rejects unsafe, malformed, and directory-only file URLs", () => {
    for (const href of [
      "file://user:password@server/share/report.pptx",
      "file://server:445/share/report.pptx",
      "file:///D:/work/report.pptx?download=1",
      "file:///D:/work/report.pptx#slide=1",
      "file:///D:/work/%zz.pptx",
      "file:///D:/work/a%00.pptx",
      "file:///D:/work/folder",
    ]) {
      expect(localFilePathFromHref(href)).toBeNull();
    }
  });

  it("leaves web and scheme links to the browser handler", () => {
    for (const href of [
      "https://example.com/report.docx",
      "http://127.0.0.1:1420/x.pdf",
      "mailto:a@b.com",
      "javascript:alert(1)",
      "vscode://file/D:/x.ts",
    ]) {
      expect(localFilePathFromHref(href)).toBeNull();
    }
  });

  it("does not claim site-root paths without a filename", () => {
    // `[docs](/docs)` is a site path in ordinary markdown; opening a file preview for it
    // would be a dead end, so only POSIX targets that name a file are treated as local.
    expect(localFilePathFromHref("/docs")).toBeNull();
    expect(localFilePathFromHref("/docs/getting-started")).toBeNull();
    expect(localFilePathFromHref("relative/report.docx")).toBeNull();
    expect(localFilePathFromHref("")).toBeNull();
    expect(localFilePathFromHref(undefined)).toBeNull();
  });
});

describe("localFilePathsInMarkdown", () => {
  it("extracts the local files an assistant message cites and ignores web links", () => {
    expect(localFilePathsInMarkdown(
      "报告在 [光模块.docx](D:/work/光模块.docx)，图见 [chart](/tmp/chart.png)，来源 [链接](https://example.com)。",
    )).toEqual(["D:/work/光模块.docx", "/tmp/chart.png"]);
  });

  it("handles angle-bracket targets used for paths with spaces", () => {
    expect(localFilePathsInMarkdown("[My Report](</Users/k/My Project/My Report.md>)"))
      .toEqual(["/Users/k/My Project/My Report.md"]);
  });

  it("returns nothing for prose without links", () => {
    expect(localFilePathsInMarkdown("已经写好了 D:/work/报告.docx，请查收。")).toEqual([]);
  });

  it("recovers a macOS deliverable whose path the model left unwrapped", () => {
    // The default macOS workspace sits under "~/Library/Application Support", so every path has a
    // space; unwrapped, CommonMark refuses the link and the deliverable vanished entirely.
    expect(localFilePathsInMarkdown(
      "[寒武纪.docx](/Users/k/Library/Application Support/catalyst_agent/cw-d/a/w/寒武纪.docx)",
    )).toEqual(["/Users/k/Library/Application Support/catalyst_agent/cw-d/a/w/寒武纪.docx"]);
  });

  it("recovers a raw-spaced Windows file URL from the screenshot", () => {
    const markdown = "[ST 京蓝公司研究报告.docx](file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx)";
    expect(repairLocalFileLinks(markdown)).toBe(
      "[ST 京蓝公司研究报告.docx](<file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx>)",
    );
    expect(localFilePathsInMarkdown(markdown)).toEqual([
      "C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx",
    ]);
  });

  it("does not discover a raw-spaced file URL shown as inline code", () => {
    expect(localFilePathsInMarkdown(
      "示例：`[report](file:///C:/Users/DELL/My Folder/report.docx)`",
    )).toEqual([]);
  });

  it("shares exact multi-backtick inline-code boundaries with link repair", () => {
    const markdown = [
      "前缀 ``[hidden-one](file:///C:/Code Samples/hidden-one.docx) ` [hidden-two](file:///C:/Code Samples/hidden-two.docx)``",
      "未闭合 ```[hidden-tail](file:///C:/Code Samples/hidden-tail.docx)",
    ].join("\n");

    expect(repairLocalFileLinks(markdown)).toBe(markdown);
    expect(localFilePathsInMarkdown(markdown)).toEqual([]);

    const closed = [
      "``[hidden](file:///C:/Code Samples/hidden.docx)``",
      "[outside](file:///C:/Published Files/outside.docx)",
    ].join("\n");
    expect(repairLocalFileLinks(closed)).toBe([
      "``[hidden](file:///C:/Code Samples/hidden.docx)``",
      "[outside](<file:///C:/Published Files/outside.docx>)",
    ].join("\n"));
    expect(localFilePathsInMarkdown(closed)).toEqual(["C:/Published Files/outside.docx"]);
  });

  it("shares CommonMark fence closing rules with link repair", () => {
    const markdown = [
      "````markdown",
      "[hidden-short](file:///C:/Code Samples/hidden-short.docx)",
      "```",
      "[hidden-after-short](file:///C:/Code Samples/hidden-after-short.docx)",
      "````` not-a-close",
      "[hidden-after-suffix](file:///C:/Code Samples/hidden-after-suffix.docx)",
      "`````",
      "[outside-backtick](file:///C:/Published Files/outside-backtick.docx)",
      "~~~markdown",
      "[hidden-suffix](file:///C:/Code Samples/hidden-suffix.docx)",
      "~~~~ still-not-a-close",
      "[hidden-after-tilde-suffix](file:///C:/Code Samples/hidden-after-tilde-suffix.docx)",
      "~~~~",
      "[outside-tilde](file:///C:/Published Files/outside-tilde.docx)",
      "```unclosed",
      "[hidden-unclosed](file:///C:/Code Samples/hidden-unclosed.docx)",
    ].join("\n");

    expect(repairLocalFileLinks(markdown)).toBe([
      "````markdown",
      "[hidden-short](file:///C:/Code Samples/hidden-short.docx)",
      "```",
      "[hidden-after-short](file:///C:/Code Samples/hidden-after-short.docx)",
      "````` not-a-close",
      "[hidden-after-suffix](file:///C:/Code Samples/hidden-after-suffix.docx)",
      "`````",
      "[outside-backtick](<file:///C:/Published Files/outside-backtick.docx>)",
      "~~~markdown",
      "[hidden-suffix](file:///C:/Code Samples/hidden-suffix.docx)",
      "~~~~ still-not-a-close",
      "[hidden-after-tilde-suffix](file:///C:/Code Samples/hidden-after-tilde-suffix.docx)",
      "~~~~",
      "[outside-tilde](<file:///C:/Published Files/outside-tilde.docx>)",
      "```unclosed",
      "[hidden-unclosed](file:///C:/Code Samples/hidden-unclosed.docx)",
    ].join("\n"));
    expect(localFilePathsInMarkdown(markdown)).toEqual([
      "C:/Published Files/outside-backtick.docx",
      "C:/Published Files/outside-tilde.docx",
    ]);
  });
});

describe("repairLocalFileLinks", () => {
  it("wraps only unwrapped local destinations that contain a space", () => {
    expect(repairLocalFileLinks("[a](/Users/k/My Project/a.md)"))
      .toBe("[a](</Users/k/My Project/a.md>)");
    expect(repairLocalFileLinks("[b](C:\\Program Files\\b.docx)"))
      .toBe("[b](<C:\\Program Files\\b.docx>)");
    // Already wrapped, no space, and web targets are all left exactly as they are.
    expect(repairLocalFileLinks("[c](</Users/k/My Project/c.md>)"))
      .toBe("[c](</Users/k/My Project/c.md>)");
    expect(repairLocalFileLinks("[d](/tmp/d.md)")).toBe("[d](/tmp/d.md)");
    expect(repairLocalFileLinks("[e](https://example.com/a b)"))
      .toBe("[e](https://example.com/a b)");
  });

  it("wraps only validated raw-spaced file URLs", () => {
    expect(repairLocalFileLinks("[win](file:///C:/Program Files/report.docx)"))
      .toBe("[win](<file:///C:/Program Files/report.docx>)");
    expect(repairLocalFileLinks("[unc](file://server/share/My Report.docx)"))
      .toBe("[unc](<file://server/share/My Report.docx>)");
    expect(repairLocalFileLinks("[posix](file:///Users/k/My Report.docx)"))
      .toBe("[posix](<file:///Users/k/My Report.docx>)");
    expect(repairLocalFileLinks("[web](https://example.com/a b.docx)"))
      .toBe("[web](https://example.com/a b.docx)");
    expect(repairLocalFileLinks("[folder](file:///C:/Users/DELL/My Folder)"))
      .toBe("[folder](file:///C:/Users/DELL/My Folder)");
    expect(repairLocalFileLinks("[bad](file:///C:/Users/DELL/%zz report.docx)"))
      .toBe("[bad](file:///C:/Users/DELL/%zz report.docx)");
    expect(repairLocalFileLinks("[wrapped](<file:///C:/Program Files/report.docx>)"))
      .toBe("[wrapped](<file:///C:/Program Files/report.docx>)");
  });

  it("leaves prose and code-like text untouched", () => {
    expect(repairLocalFileLinks("没有链接的正文")).toBe("没有链接的正文");
    expect(repairLocalFileLinks("[空](" + ")")).toBe("[空]()");
    expect(repairLocalFileLinks(
      "示例：`[report](file:///C:/Users/DELL/My Folder/report.docx)`",
    )).toBe("示例：`[report](file:///C:/Users/DELL/My Folder/report.docx)`");
  });

  it("leaves raw-spaced file links inside fenced code blocks untouched", () => {
    const markdown = [
      "```markdown",
      "[backtick](file:///C:/Users/DELL/My Folder/backtick report.docx)",
      "example text",
      "```",
      "~~~md",
      "[tilde](file:///C:/Users/DELL/My Folder/tilde report.docx)",
      "example text",
      "~~~",
      "```markdown",
      "[unclosed](file:///C:/Users/DELL/My Folder/unclosed report.docx)",
      "example text",
    ].join("\n");

    expect(repairLocalFileLinks(markdown)).toBe(markdown);
  });

  it("honors valid fenced-code closing syntax before resuming repair", () => {
    const markdown = [
      "````markdown",
      "[short](file:///C:/Users/DELL/My Folder/short close.docx)",
      "```",
      "[still-backtick](file:///C:/Users/DELL/My Folder/still code.docx)",
      "`````",
      "[outside-backtick](file:///C:/Users/DELL/My Folder/outside code.docx)",
      "~~~markdown",
      "[suffix](file:///C:/Users/DELL/My Folder/suffix close.docx)",
      "~~~not-a-close",
      "[still-tilde](file:///C:/Users/DELL/My Folder/still tilde.docx)",
      "~~~~",
      "[outside-tilde](file:///C:/Users/DELL/My Folder/outside tilde.docx)",
    ].join("\n");

    expect(repairLocalFileLinks(markdown)).toBe([
      "````markdown",
      "[short](file:///C:/Users/DELL/My Folder/short close.docx)",
      "```",
      "[still-backtick](file:///C:/Users/DELL/My Folder/still code.docx)",
      "`````",
      "[outside-backtick](<file:///C:/Users/DELL/My Folder/outside code.docx>)",
      "~~~markdown",
      "[suffix](file:///C:/Users/DELL/My Folder/suffix close.docx)",
      "~~~not-a-close",
      "[still-tilde](file:///C:/Users/DELL/My Folder/still tilde.docx)",
      "~~~~",
      "[outside-tilde](<file:///C:/Users/DELL/My Folder/outside tilde.docx>)",
    ].join("\n"));
  });
});

describe("normalizePathForMatch", () => {
  it("makes Windows and POSIX spellings comparable", () => {
    expect(normalizePathForMatch("D:\\Work\\Out\\报告.DOCX")).toBe("d:/work/out/报告.docx");
    expect(normalizePathForMatch("/tmp/out/")).toBe("/tmp/out");
  });
});
