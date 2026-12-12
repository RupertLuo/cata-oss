// Boundary: Renderer tests for visible conversation items and local message actions.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import { clearConversationThumbnailCache } from "./conversation-image-loader";
import {
  ConversationItem,
  sameConversationItem,
  sameGeneratedImages,
} from "./ConversationItem";

describe("ConversationItem", () => {
  it("shows compact path references, preserves descriptions and opens the original file", () => {
    const path = "/workspace/very-long-directory/source-data/report.xlsx";
    const open = vi.fn();
    render(
      <ConversationItem
        item={{
          id: "compact-path",
          kind: "agentMessage",
          state: "completed",
          text: `[${path}](${path}) 和 \`${path}\`，另见 [原始报表](${path})。\n\n\`\`\`sh\ncat ${path}\n\`\`\``,
        }}
        surface="main"
        onOpenFilePath={open}
      />,
    );
    const links = screen.getAllByRole("link", { name: "report.xlsx" });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("title", path);
    fireEvent.click(links[1]);
    expect(open).toHaveBeenCalledWith(path);
    expect(screen.getByRole("link", { name: "原始报表" })).toHaveAttribute(
      "data-file-path",
      path,
    );
    expect(document.querySelector("pre")?.textContent).toContain(`cat ${path}`);
  });

  afterEach(() => {
    cleanup();
    clearConversationThumbnailCache();
  });

  it("marks agent-cited local files for the preview panel and leaves web links to the browser", () => {
    // Deliverables are surfaced as ordinary markdown links now, so the anchor must survive
    // react-markdown's url sanitizer and carry the path the shell opens a preview with.
    render(
      <ConversationItem
        item={{
          id: "agent-file-link",
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: "报告已生成：[光模块行业深度研究报告.docx](D:/work/光模块行业深度研究报告.docx)，参考 [来源](https://example.com/a)。",
        }}
        surface="main"
      />,
    );

    const file = screen.getByRole("link", {
      name: "光模块行业深度研究报告.docx",
    });
    expect(file).toHaveAttribute(
      "data-file-path",
      "D:/work/光模块行业深度研究报告.docx",
    );
    expect(file).not.toHaveAttribute("data-inapp-link");
    const web = screen.getByRole("link", { name: "来源" });
    expect(web).toHaveAttribute("data-inapp-link", "true");
    expect(web).not.toHaveAttribute("data-file-path");
  });

  it("recovers a macOS deliverable whose spaced path the model left unwrapped", () => {
    // "~/Library/Application Support" puts a space in every macOS workspace path, and CommonMark
    // rejects an unwrapped destination containing one — the whole [..](..) rendered as literal
    // text, so the deliverable was neither clickable nor carded. See repairLocalFileLinks.
    const macPath =
      "/Users/k/Library/Application Support/catalyst_agent" +
      "/cw-d/t9eeb47281e81y8d/w/寒武纪_688256_公司研究报告.docx";
    const onOpenFilePath = vi.fn();
    render(
      <ConversationItem
        item={{
          id: "agent-mac-link",
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: `全部格式检查通过。\n\n[寒武纪_688256_公司研究报告.docx](${macPath})`,
        }}
        onOpenFilePath={onOpenFilePath}
        surface="main"
      />,
    );

    const link = screen.getByRole("link", {
      name: "寒武纪_688256_公司研究报告.docx",
    });
    expect(link).toHaveAttribute("data-file-path", macPath);
    fireEvent.click(link);
    expect(onOpenFilePath).toHaveBeenCalledWith(macPath);
  });

  it("opens a file URL in the preview instead of the embedded browser", () => {
    const onOpenFilePath = vi.fn();
    render(
      <ConversationItem
        item={{
          id: "agent-file-url",
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: "[今日新闻速览.pptx](file:///D:/work/%E4%BB%8A%E6%97%A5%E6%96%B0%E9%97%BB%E9%80%9F%E8%A7%88.pptx)",
        }}
        onOpenFilePath={onOpenFilePath}
        surface="main"
      />,
    );

    const link = screen.getByRole("link", { name: "今日新闻速览.pptx" });
    expect(link).toHaveAttribute("data-file-path", "D:/work/今日新闻速览.pptx");
    expect(link).not.toHaveAttribute("data-inapp-link");
    fireEvent.click(link);
    expect(onOpenFilePath).toHaveBeenCalledWith("D:/work/今日新闻速览.pptx");
  });

  it("opens the raw-spaced Chinese file URL from the final assistant content in preview", () => {
    const onOpenFilePath = vi.fn();
    const path = "C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx";
    render(
      <ConversationItem
        item={{
          id: "agent-spaced-file-url",
          kind: "agentMessage" as const,
          state: "completed" as const,
          text: `已完成，文件在此：[ST 京蓝公司研究报告.docx](file:///${path})`,
        }}
        onOpenFilePath={onOpenFilePath}
        surface="main"
      />,
    );

    const link = screen.getByRole("link", { name: "ST 京蓝公司研究报告.docx" });
    expect(link).toHaveAttribute("data-file-path", path);
    expect(link).not.toHaveAttribute("data-inapp-link");
    fireEvent.click(link);
    expect(onOpenFilePath).toHaveBeenCalledWith(path);
  });

  it("keeps main assistant actions separate from Markdown without changing side actions", () => {
    const item = {
      id: "agent-response-actions",
      kind: "agentMessage" as const,
      state: "completed" as const,
      text: "最后一个段落。",
    };
    const main = render(<ConversationItem item={item} surface="main" />);
    const side = render(<ConversationItem item={item} surface="side" />);

    expect(
      main.container.querySelector(".message-body .message-actions"),
    ).toBeNull();
    expect(
      main.container.querySelector(".message > .message-response-actions"),
    ).not.toBeNull();
    expect(
      side.container.querySelector(".message-response-actions"),
    ).toBeNull();
    expect(
      side.container.querySelector(".message > .message-actions"),
    ).not.toBeNull();
  });

  it("recognizes an unchanged historical item across full thread snapshots", () => {
    const first = {
      id: "agent-1",
      kind: "agentMessage" as const,
      state: "completed" as const,
      text: "stable markdown",
      reasoningSummary: ["same"],
    };
    expect(
      sameConversationItem(first, { ...first, reasoningSummary: ["same"] }),
    ).toBe(true);
    expect(sameConversationItem(first, { ...first, text: "new delta" })).toBe(
      false,
    );
  });

  it("detects every live tool-card field used by timeline reconciliation", () => {
    const first = {
      id: "tool-1",
      kind: "mcpToolCall" as const,
      state: "streaming" as const,
      inputSummary: "query",
      errorMessage: "failed",
      terminalInteractionCount: 1,
      progressMessages: ["Connecting"],
      details: [{ label: "Plugin", value: "plugin-1" }],
      fileChanges: [{ path: "src/lib.rs", kind: "update", diff: "+one" }],
    };
    expect(
      sameConversationItem(first, {
        ...first,
        progressMessages: ["Connecting"],
      }),
    ).toBe(true);
    expect(
      sameConversationItem(first, { ...first, inputSummary: "other" }),
    ).toBe(false);
    expect(
      sameConversationItem(first, { ...first, errorMessage: "other" }),
    ).toBe(false);
    expect(
      sameConversationItem(first, { ...first, terminalInteractionCount: 2 }),
    ).toBe(false);
    expect(
      sameConversationItem(first, {
        ...first,
        progressMessages: ["Searching"],
      }),
    ).toBe(false);
    expect(
      sameConversationItem(first, {
        ...first,
        details: [{ label: "Plugin", value: "plugin-2" }],
      }),
    ).toBe(false);
    expect(
      sameConversationItem(first, {
        ...first,
        fileChanges: [{ path: "src/lib.rs", kind: "update", diff: "+two" }],
      }),
    ).toBe(false);
  });

  it("keeps provider reasoning out of business messages and displays localized status", () => {
    render(
      <ConversationItem
        item={{
          id: "reasoning-1",
          kind: "reasoning",
          state: "completed",
          reasoningSummary: ["完整摘要"],
          reasoningContent: ["完整 reasoning 内容"],
        }}
      />,
    );

    expect(screen.queryByText("完整摘要")).not.toBeInTheDocument();
    expect(screen.queryByText("完整 reasoning 内容")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("分析完成");
  });

  it("renders web search activity as a compact recognized item", () => {
    render(
      <ConversationItem
        item={
          {
            id: "search-1",
            kind: "webSearch",
            state: "streaming",
            text: "NVIDIA annual report",
            webSearchAction: "search",
            webSearchQueries: ["NVIDIA 10-K", "NVIDIA annual report"],
          } as never
        }
      />,
    );

    expect(screen.getByText("正在搜索网页")).toBeVisible();
    expect(
      screen.getByText("NVIDIA 10-K · NVIDIA annual report"),
    ).toBeVisible();
    expect(screen.queryByText("未识别的运行项")).not.toBeInTheDocument();
  });

  it("shows local actions for selected text and never copies an unselected full message", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onAddToConversation = vi.fn();
    render(
      <ConversationItem
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text: "需要追问的结论",
        }}
        onAddToConversation={onAddToConversation}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "复制消息" }),
    ).not.toBeInTheDocument();
    selectText(screen.getByText("需要追问的结论"), 0, 4);
    expect(screen.getByRole("toolbar", { name: "选中文字操作" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "复制选中文字" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("需要追问"));
    expect(screen.getByRole("button", { name: "已复制" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "添加到对话" }));
    expect(onAddToConversation).toHaveBeenCalledWith("需要追问");
  });

  it("offers the documented message menu actions", () => {
    const onAddToConversation = vi.fn();
    render(
      <ConversationItem
        item={{
          id: "agent-actions",
          kind: "agentMessage",
          state: "completed",
          text: "需要追问的结论",
        }}
        onAddToConversation={onAddToConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));
    expect(
      screen.queryByRole("menuitem", { name: "复制" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "添加到对话" }));
    expect(onAddToConversation).toHaveBeenCalledWith("需要追问的结论");
  });

  it("uses the visible deferred text for actions and completed text immediately", () => {
    const onAddToConversation = vi.fn();
    let update!: (value: {
      state: "streaming" | "completed";
      text: string;
    }) => void;
    function Harness() {
      const [snapshot, setSnapshot] = useState({
        state: "streaming" as "streaming" | "completed",
        text: "可见旧文本",
      });
      update = setSnapshot;
      return (
        <ConversationItem
          item={{ id: "agent-deferred", kind: "agentMessage", ...snapshot }}
          onAddToConversation={onAddToConversation}
        />
      );
    }
    render(<Harness />);

    flushSync(() => update({ state: "streaming", text: "尚未可见的新文本" }));
    expect(screen.getByText("可见旧文本")).toBeVisible();
    flushSync(() =>
      screen.getByRole("button", { name: "更多消息操作" }).click(),
    );
    flushSync(() =>
      screen.getByRole("menuitem", { name: "添加到对话" }).click(),
    );
    expect(onAddToConversation).toHaveBeenLastCalledWith("可见旧文本");

    flushSync(() => update({ state: "completed", text: "立即可见的最终文本" }));
    expect(screen.getByText("立即可见的最终文本")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加到对话" }));
    expect(onAddToConversation).toHaveBeenLastCalledWith("立即可见的最终文本");
  });

  it("keeps the main response DOM stable when the message menu opens", async () => {
    const { container } = render(
      <ConversationItem
        item={{
          id: "agent-menu-stable",
          kind: "agentMessage",
          state: "completed",
          text: "稳定正文\n\n```ts\nconst stable = true;\n```",
        }}
        surface="main"
      />,
    );
    const response = container.querySelector(".main-chat-code-block");
    expect(response).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));

    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "消息操作" })).toBeVisible();
    });
    expect(container.querySelector(".main-chat-code-block")).toBe(response);
  });

  it("keeps the main response DOM stable when the selection toolbar opens", () => {
    const { container } = render(
      <ConversationItem
        item={{
          id: "agent-selection-stable",
          kind: "agentMessage",
          state: "completed",
          text: "稳定正文\n\n```ts\nconst stable = true;\n```",
        }}
        surface="main"
      />,
    );
    const response = container.querySelector(".main-chat-code-block");
    expect(response).not.toBeNull();

    selectText(screen.getByText("稳定正文"), 0, 2);

    expect(screen.getByRole("toolbar", { name: "选中文字操作" })).toBeVisible();
    expect(container.querySelector(".main-chat-code-block")).toBe(response);
  });

  it("renders an agent Markdown table inside a dedicated responsive shell", () => {
    const { container } = render(
      <ConversationItem
        item={{
          id: "agent-table-1",
          kind: "agentMessage",
          state: "completed",
          text: "| 文件 | 说明 |\n| --- | --- |\n| 报告.html | 正式报告 |",
        }}
      />,
    );

    expect(screen.getByRole("table")).toBeVisible();
    expect(screen.getByRole("columnheader", { name: "文件" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "正式报告" })).toBeVisible();
    expect(container.querySelector(".markdown-table-shell > table")).toBe(
      screen.getByRole("table"),
    );
  });

  it("renders main-chat Markdown as a compact technical document", () => {
    const { container } = render(
      <ConversationItem
        item={{
          id: "agent-rich-main",
          kind: "agentMessage",
          state: "completed",
          text: [
            "## 调整结果",
            "",
            "- 保留过程",
            "- 回复不跳变",
            "",
            "> 注意：不会修改侧边聊天",
            "",
            "```ts",
            "const stable = true;",
            "```",
          ].join("\n"),
        }}
        surface="main"
      />,
    );

    expect(container.querySelector(".main-chat-rich-text")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "调整结果" })).toBeVisible();
    expect(
      screen.getByText(/不会修改侧边聊天/).closest("blockquote"),
    ).toHaveClass("main-chat-note");
    expect(screen.getByRole("button", { name: "复制代码" })).toBeVisible();
  });

  it("marks only a streaming main response for the inline caret", () => {
    const { rerender } = render(
      <ConversationItem
        item={{
          id: "agent-stream",
          kind: "agentMessage",
          state: "streaming",
          text: "生成中",
        }}
        surface="main"
      />,
    );
    expect(screen.getByTestId("main-agent-response")).toHaveClass(
      "is-streaming-response",
    );

    rerender(
      <ConversationItem
        item={{
          id: "agent-stream",
          kind: "agentMessage",
          state: "completed",
          text: "生成完成",
        }}
        surface="main"
      />,
    );
    expect(screen.getByTestId("main-agent-response")).not.toHaveClass(
      "is-streaming-response",
    );
  });

  it("leaves side-surface Markdown and selection presentation unchanged", () => {
    const { container } = render(
      <ConversationItem
        item={{
          id: "agent-rich-side",
          kind: "agentMessage",
          state: "completed",
          text: "```ts\nconst side = true;\n```",
        }}
        surface="side"
      />,
    );

    expect(container.querySelector(".main-chat-rich-text")).toBeNull();
    expect(container.querySelector(".message-body pre code")).toHaveTextContent(
      "const side = true;",
    );
    expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
  });

  it("copies a main-chat code block and reports clipboard failure", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <ConversationItem
        item={{
          id: "agent-code-copy",
          kind: "agentMessage",
          state: "completed",
          text: "```powershell\nGet-Location\n```",
        }}
        surface="main"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Get-Location"));
    expect(screen.getByRole("button", { name: "复制失败" })).toBeVisible();
  });

  it("collapses a long main-chat quote into a native disclosure", () => {
    render(
      <ConversationItem
        item={{
          id: "agent-long-detail",
          kind: "agentMessage",
          state: "completed",
          text: `> ${"补充信息 ".repeat(70)}`,
        }}
        surface="main"
      />,
    );

    expect(screen.getByText("查看详情").closest("details")).not.toHaveAttribute(
      "open",
    );
  });

  it("removes decorative emoji from agent headings without changing body content", () => {
    render(
      <ConversationItem
        item={{
          id: "agent-headings-1",
          kind: "agentMessage",
          state: "completed",
          text: "# 交付完成 ✅\n\n## 📄 交付文件\n\n正文状态保留 ✅",
        }}
      />,
    );

    expect(screen.getByRole("heading", { name: "交付完成" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "交付文件" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /✅|📄/u })).toBeNull();
    expect(screen.getByText("正文状态保留 ✅")).toBeVisible();
  });

  it("renders a structured generated image inside an agent reply without path prose", async () => {
    const inspect = vi.fn(async () => ({
      height: 512,
      modifiedAtMs: 10,
      name: "generated.png",
      path: "/private/generated_images/thread/generated.png",
      previewUrl: "data:image/png;base64,cG5n",
      width: 512,
    }));
    const inspectFull = vi.fn(async (): Promise<TurnAttachment> => ({
      kind: "image",
      name: "generated.png",
      path: "/private/generated_images/thread/generated.png",
      previewUrl: "data:image/png;base64,cG5n",
    }));
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: inspect,
        inspectTurnAttachment: inspectFull,
      },
    });
    render(
      <ConversationItem
        generatedImages={[
          {
            id: "image-1",
            description: "湖泊",
            savedPath: "/private/generated_images/thread/generated.png",
          },
        ]}
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text:
            "已生成。\n\n![湖泊](generated.png)\n\n" +
            "图片已保存至：`/private/generated_images/thread/generated.png`\n\n继续编辑即可。",
        }}
      />,
    );

    const image = await screen.findByRole("img", { name: "湖泊" });
    expect(image).toHaveAttribute("src", "data:image/png;base64,cG5n");
    expect(inspect).toHaveBeenCalledWith(
      "/private/generated_images/thread/generated.png",
    );
    expect(inspectFull).not.toHaveBeenCalled();
    expect(screen.getByText("继续编辑即可。")).toBeVisible();
    expect(document.body).not.toHaveTextContent("generated_images/thread");
  });

  it("appends unreferenced generated images in descriptor order", async () => {
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
          height: 512,
          modifiedAtMs: 10,
          name: path.split("/").at(-1) ?? "generated.png",
          path,
          previewUrl: `data:image/png;base64,${path.includes("first") ? "MQ==" : "Mg=="}`,
          width: 512,
        })),
        inspectTurnAttachment: vi.fn(async () => null),
      },
    });
    render(
      <ConversationItem
        generatedImages={[
          {
            id: "first",
            description: "第一张",
            savedPath: "/generated/first.png",
          },
          {
            id: "second",
            description: "第二张",
            savedPath: "/generated/second.png",
          },
        ]}
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text: "done",
        }}
      />,
    );

    expect(
      (await screen.findAllByRole("img")).map((node) =>
        node.getAttribute("alt"),
      ),
    ).toEqual(["第一张", "第二张"]);
  }, 15_000);

  it("blocks unmatched local image requests but keeps web and data images", () => {
    render(
      <ConversationItem
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text:
            "![local](/Users/name/private.png)\n\n" +
            "![web](https://example.com/public.png)\n\n" +
            "![data](data:image/png;base64,cG5n)",
        }}
      />,
    );

    expect(screen.queryByRole("img", { name: "local" })).toBeNull();
    expect(screen.getByText("local")).toHaveClass("markdown-image-unavailable");
    for (const [name, source] of [
      ["web", "https://example.com/public.png"],
      ["data", "data:image/png;base64,cG5n"],
    ]) {
      const image = screen.getByRole("img", { name });
      expect(image).toHaveAttribute("src", source);
      expect(image).toHaveAttribute("loading", "lazy");
      expect(image).toHaveAttribute("decoding", "async");
    }
  });

  it("copies only visible agent text around a generated image", async () => {
    const onAddToConversation = vi.fn();
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: vi.fn(async () => null),
        inspectTurnAttachment: vi.fn(async () => null),
      },
    });
    render(
      <ConversationItem
        generatedImages={[
          {
            id: "image-1",
            description: "湖泊",
            savedPath: "/private/generated_images/generated.png",
          },
        ]}
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text:
            "已生成。\n\n![湖泊](generated.png)\n\n" +
            "图片已保存至：`/private/generated_images/generated.png`\n\n继续编辑即可。",
        }}
        onAddToConversation={onAddToConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加到对话" }));
    expect(onAddToConversation).toHaveBeenCalledWith(
      "已生成。\n\n继续编辑即可。",
    );
  });

  it("compares generated image descriptor values for memo reconciliation", () => {
    const first = [
      { id: "image-1", description: "湖泊", savedPath: "/one.png" },
    ];
    expect(sameGeneratedImages(first, [{ ...first[0] }])).toBe(true);
    expect(
      sameGeneratedImages(first, [{ ...first[0], savedPath: "/two.png" }]),
    ).toBe(false);
  });

  it("offers edit and rerun only for an eligible user message", () => {
    const onEdit = vi.fn();
    const onRerun = vi.fn();
    const { rerender } = render(
      <ConversationItem
        historicalActions={{ onEdit, onRerun }}
        item={{
          id: "user-1",
          kind: "userMessage",
          state: "completed",
          text: "user text",
        }}
      />,
    );

    screen.getByRole("button", { name: "编辑并重新执行" }).click();
    screen.getByRole("button", { name: "从此处重新执行" }).click();
    expect(onEdit).toHaveBeenCalledOnce();
    expect(onRerun).toHaveBeenCalledOnce();

    rerender(
      <ConversationItem
        historicalActions={{ onEdit, onRerun }}
        item={{
          id: "agent-1",
          kind: "agentMessage",
          state: "completed",
          text: "answer",
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "编辑并重新执行" })).toBeNull();
    expect(screen.queryByRole("button", { name: "从此处重新执行" })).toBeNull();
  });

  it("disables historical actions and exposes pending feedback", () => {
    render(
      <ConversationItem
        historicalActions={{
          disabled: true,
          onEdit: vi.fn(),
          onRerun: vi.fn(),
          pendingLabel: "正在创建副本…",
        }}
        item={{
          id: "user-1",
          kind: "userMessage",
          state: "completed",
          text: "user text",
        }}
      />,
    );

    expect(
      screen.getByRole("button", { name: "编辑并重新执行" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "从此处重新执行" }),
    ).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("正在创建副本…");
  });

  it("collapses completed commands and expands a running command", () => {
    const { rerender } = render(
      <ConversationItem
        item={{
          id: "command-1",
          kind: "commandExecution",
          state: "completed",
          command: "git status",
          output: "clean",
          exitCode: 0,
        }}
      />,
    );
    expect(screen.getByLabelText("状态：已完成")).toBeVisible();
    expect(screen.getByText("git status")).toBeInTheDocument();

    rerender(
      <ConversationItem
        item={{
          id: "command-1",
          kind: "commandExecution",
          state: "streaming",
          command: "git status",
        }}
      />,
    );
    expect(screen.getByLabelText("状态：进行中")).toBeVisible();
  });

  it("renders common native activity items without unknown fallbacks", () => {
    const { rerender } = render(
      <ConversationItem
        item={{
          id: "plan-1",
          kind: "plan",
          state: "completed",
          text: "1. Inspect",
        }}
      />,
    );
    expect(screen.getByText("计划")).toBeVisible();
    expect(screen.getByText("Inspect")).toBeVisible();

    rerender(
      <ConversationItem
        item={{
          id: "image-1",
          kind: "imageView",
          state: "completed",
          text: "D:/shot.png",
        }}
      />,
    );
    expect(screen.getByText("查看图片")).toBeVisible();
    expect(screen.getByText("D:/shot.png")).toBeVisible();

    rerender(
      <ConversationItem
        item={{
          id: "compact-1",
          kind: "contextCompaction",
          state: "completed",
        }}
      />,
    );
    expect(screen.getByText("已压缩上下文")).toBeVisible();
    expect(screen.queryByText("未识别的运行项")).not.toBeInTheDocument();
  });

  it("renders hook prompts and subagent activity as independent native cards", () => {
    const { rerender } = render(
      <ConversationItem
        item={{
          id: "hook-1",
          kind: "hookPrompt",
          state: "completed",
          text: "Run workspace checks",
          details: [{ label: "Hook run", value: "hook-run-1" }],
        }}
      />,
    );
    expect(screen.getByText("Hook 提示")).toBeVisible();
    expect(screen.getByText("Run workspace checks")).toBeVisible();
    expect(screen.queryByText("未识别的运行项")).not.toBeInTheDocument();

    rerender(
      <ConversationItem
        item={{
          id: "subagent-1",
          kind: "subAgentActivity",
          state: "completed",
          text: "/root/reviewer",
          activityStatus: "interacted",
          details: [{ label: "Agent thread", value: "thread-child" }],
        }}
      />,
    );
    expect(screen.getByText("子代理交互")).toBeVisible();
    expect(screen.getByText("/root/reviewer")).toBeVisible();
    expect(screen.queryByText("未识别的运行项")).not.toBeInTheDocument();
  });

  it("routes image generation through the progressive card and reconciles completion", async () => {
    const inspectTurnAttachment = vi.fn(async (path: string) => ({
      name: "generated.png",
      path,
      kind: "image" as const,
      previewUrl: "data:image/png;base64,cG5n",
    }));
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
          height: 512,
          modifiedAtMs: 10,
          name: "generated.png",
          path,
          previewUrl: "data:image/png;base64,cG5n",
          width: 512,
        })),
        inspectTurnAttachment,
        revealTurnAttachment: vi.fn(async () => ({ status: "shown" as const })),
      },
    });
    const streaming = {
      id: "image-1",
      kind: "imageGeneration" as const,
      state: "streaming" as const,
      text: "电影海报",
    };
    const completed = {
      ...streaming,
      state: "completed" as const,
      savedPath: "/private/tmp/generated.png",
    };

    expect(sameConversationItem(streaming, completed)).toBe(false);
    const { rerender } = render(<ConversationItem item={streaming} />);
    expect(screen.getByText("正在生成图片")).toBeVisible();
    rerender(<ConversationItem item={completed} />);
    expect(await screen.findByRole("img", { name: "电影海报" })).toBeVisible();
    expect(screen.queryByRole("status", { name: "图片已生成" })).toBeNull();
  });
});

function selectText(element: HTMLElement, start: number, end: number): void {
  const node = element.firstChild;
  if (!node) throw new Error("Expected a text node to select");
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.pointerUp(element);
}
