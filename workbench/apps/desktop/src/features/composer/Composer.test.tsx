/**
 * 证明：草稿/附件/权限/菜单协同，以及模型 reasoning 随 Turn 提交和切换恢复。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：本文件拥有手工 models、mock callbacks 与 DOM；每例 cleanup，附件不访问磁盘。
 * 触发：Composer 交互、提交绑定或共享 fixture 变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/composer/Composer.test.tsx
 * 不证明：Backend 授权、Runtime 执行、模型展示细节或真实窗口几何。
 */

import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import { Composer } from "./Composer";

afterEach(cleanup);

const pptProModel = {
  modelId: "openai/gpt-5.6-sol",
  modelProvider: "catalyst" as const,
  displayName: "GPT-5.6 Sol",
  providerId: "openai",
  providerDisplayName: "OpenAI",
  supportedReasoningEfforts: ["high"] as const,
  defaultReasoningEffort: "high" as const,
};

function stationTransfer(itemId: string): DataTransfer {
  const values = new Map<string, string>();
  const dataTransfer = {
    effectAllowed: "uninitialized",
    files: [],
    get types() {
      return [...values.keys()];
    },
    getData: (type: string) => values.get(type) ?? "",
    setData: (type: string, value: string) => {
      values.set(type, value);
    },
  } as unknown as DataTransfer;
  writeTransferStationItem(dataTransfer, itemId);
  return dataTransfer;
}

describe("Composer", () => {
  it("resolves a station attachment through existing inspection without consuming it", async () => {
    const onResult = vi.fn();
    const send = vi.fn(async () => undefined);
    const resolve = vi.fn(async () => ({
      kind: "attachment" as const,
      path: "/absolute/report.pdf",
    }));
    const inspect = vi.fn(async () => ({
      name: "report.pdf",
      path: "/absolute/report.pdf",
      kind: "file" as const,
    }));
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onInspectAttachment={inspect}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={resolve}
        onTransferStationItemResult={onResult}
        onSend={send}
      />,
    );

    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("item-1") });

    expect(await screen.findByTitle("report.pdf")).toBeInTheDocument();
    expect(resolve).toHaveBeenCalledWith("item-1");
    expect(inspect).toHaveBeenCalledWith("/absolute/report.pdf");
    expect(onResult).toHaveBeenCalledWith("item-1", null);
    const sendButton = screen.getByRole("button", { name: "发送" });
    expect(sendButton).toBeEnabled();
    fireEvent.click(sendButton);
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "查看这些资料",
        [],
        [{ name: "report.pdf", path: "/absolute/report.pdf", kind: "file" }],
        "high",
        "ask",
      ),
    );
  });

  it("merges a station quote through current quote serialization", async () => {
    const send = vi.fn(async () => undefined);
    const onResult = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={vi.fn(async () => ({
          kind: "quote" as const,
          title: "RSS 文章",
          text: "需要引用的正文",
        }))}
        onTransferStationItemResult={onResult}
        onSend={send}
      />,
    );

    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("item-quote") });
    expect(await screen.findByText("需要引用的正文")).toBeInTheDocument();
    expect(onResult).toHaveBeenCalledWith("item-quote", null);
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "请总结" },
    });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "引用内容：\n> 需要引用的正文\n\n请总结",
        [],
        [],
        "high",
        "ask",
      ),
    );
  });

  it("keeps station resolve failures local and actionable", async () => {
    const onResult = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={vi.fn(async () => {
          throw new LocalApiError(503, {
            code: "transfer_station_resolve_failed",
            message: "The transfer item could not be resolved.",
            action: "Retry adding the item to this conversation.",
            diagnostic: {
              source: "local-core",
              rawCode: "TRANSFER_ITEM_UNAVAILABLE",
              rawMessage: "transfer item lease expired before resolve",
              rawAction: null,
            },
          });
        })}
        onTransferStationItemResult={onResult}
        onSend={vi.fn()}
      />,
    );

    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("item-failed") });

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "transfer_station_resolve_failed",
    );
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(
      "transfer item lease expired before resolve",
    );
    expect(onResult).not.toHaveBeenCalled();
  });

  it("merges an older picker success without clearing a newer transfer failure", async () => {
    let finishPicker!: (attachments: TurnAttachment[]) => void;
    const picker = new Promise<TurnAttachment[]>((resolve) => {
      finishPicker = resolve;
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPickAttachments={vi.fn(() => picker)}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={vi.fn(async () => {
          throw new LocalApiError(503, {
            code: "transfer_station_resolve_failed",
            message: "The transfer item could not be resolved.",
            diagnostic: {
              source: "local-core",
              rawCode: "TRANSFER_ITEM_UNAVAILABLE",
              rawMessage: "newer transfer operation failed",
              rawAction: null,
            },
          });
        })}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, { dataTransfer: stationTransfer("newer-item") });
    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "transfer_station_resolve_failed",
    );

    finishPicker([{ name: "stale.pdf", path: "/stale.pdf", kind: "file" }]);
    expect(await screen.findByTitle("stale.pdf")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "transfer_station_resolve_failed",
    );
  });

  it("merges overlapping successful picker and drop imports", async () => {
    let finishPicker!: (attachments: TurnAttachment[]) => void;
    const picker = new Promise<TurnAttachment[]>((resolve) => {
      finishPicker = resolve;
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onImportAttachments={vi.fn(async () => [
          {
            name: "dropped.pdf",
            path: "/dropped.pdf",
            kind: "file" as const,
          },
        ])}
        onPickAttachments={vi.fn(() => picker)}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, {
      dataTransfer: { files: [new File(["drop"], "dropped.pdf")] },
    });
    expect(await screen.findByTitle("dropped.pdf")).toBeInTheDocument();

    finishPicker([{ name: "picked.pdf", path: "/picked.pdf", kind: "file" }]);
    expect(await screen.findByTitle("picked.pdf")).toBeInTheDocument();
    expect(screen.getByTitle("dropped.pdf")).toBeInTheDocument();
  });

  it("clears an older validation notice before showing a newer picker failure", async () => {
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onImportAttachments={vi.fn(async () => [])}
        onPickAttachments={vi.fn(async () => {
          throw new LocalApiError(503, {
            code: "attachment_pick_failed",
            message: "The attachment picker failed.",
          });
        })}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;
    fireEvent.drop(form, {
      dataTransfer: { files: [new File(["x"], "x.pdf")] },
    });
    expect(await screen.findByText(/有 1 个文件未能添加/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "attachment_pick_failed",
    );
    expect(screen.queryByText(/有 1 个文件未能添加/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("keeps missing, duplicate, and over-limit station attachments in the draft boundary", async () => {
    const onResult = vi.fn();
    const paths = [
      "/absolute/missing.pdf",
      "/absolute/a.pdf",
      "/absolute/a.pdf",
      "/absolute/b.pdf",
    ];
    const resolve = vi.fn(async () => ({
      kind: "attachment" as const,
      path: paths.shift()!,
    }));
    const inspect = vi.fn(async (path: string) =>
      path.endsWith("missing.pdf")
        ? null
        : {
            name: path.split("/").at(-1)!,
            path,
            kind: "file" as const,
          },
    );
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        maximumAttachmentLeaves={1}
        onInspectAttachment={inspect}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={resolve}
        onTransferStationItemResult={onResult}
        onSend={vi.fn()}
      />,
    );
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;

    fireEvent.drop(form, { dataTransfer: stationTransfer("missing") });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "无法读取这个文件",
    );

    fireEvent.drop(form, { dataTransfer: stationTransfer("first") });
    expect(await screen.findByTitle("a.pdf")).toBeInTheDocument();

    fireEvent.drop(form, { dataTransfer: stationTransfer("duplicate") });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "这个文件已在当前对话中",
      ),
    );
    expect(screen.getAllByTitle("a.pdf")).toHaveLength(1);

    fireEvent.drop(form, { dataTransfer: stationTransfer("over-limit") });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "每轮最多添加 1 个附件文件",
      ),
    );
    expect(screen.queryByTitle("b.pdf")).not.toBeInTheDocument();
    expect(inspect).toHaveBeenCalledTimes(4);
    expect(onResult.mock.calls).toEqual([
      ["missing", "无法读取这个文件，请确认文件仍然可用后重试。"],
      ["first", null],
      ["duplicate", "这个文件已在当前对话中。"],
      ["over-limit", "每轮最多添加 1 个附件文件。"],
    ]);
  });

  it("reports duplicate and over-limit station quotes to their source items", async () => {
    const onResult = vi.fn();
    const inserts = ["引用 1", "引用 9"];
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedDraft={{
          attachments: [],
          quotes: Array.from({ length: 8 }, (_, index) => `引用 ${index + 1}`),
          revision: 1,
        }}
        onPrewarm={vi.fn()}
        onResolveTransferStationItem={vi.fn(async () => ({
          kind: "quote" as const,
          title: "引用",
          text: inserts.shift()!,
        }))}
        onTransferStationItemResult={onResult}
        onSend={vi.fn()}
      />,
    );
    const form = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form")!;

    fireEvent.drop(form, { dataTransfer: stationTransfer("duplicate-quote") });
    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(
        "duplicate-quote",
        "这段引用已在当前对话中。",
      ),
    );
    fireEvent.drop(form, { dataTransfer: stationTransfer("over-limit-quote") });
    await waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(
        "over-limit-quote",
        "每次最多加入 8 段引用，请先移除一段后重试。",
      ),
    );
  });

  it("keeps quoted content separate from the typed draft and submits both visibly", async () => {
    const send = vi.fn(async () => undefined);
    const view = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "我还想继续输入" } });

    view.rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedDraft={{
          attachments: [],
          quotes: ["被引用的回答片段"],
          revision: 1,
        }}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    expect(input).toHaveValue("我还想继续输入");
    expect(screen.getByLabelText("已引用内容")).toHaveTextContent(
      "被引用的回答片段",
    );
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "引用内容：\n> 被引用的回答片段\n\n我还想继续输入",
        [],
        [],
        "high",
        "ask",
      ),
    );
  });

  it("removes a quoted draft without changing the text input", () => {
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedDraft={{ attachments: [], quotes: ["不要保留"], revision: 1 }}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "保留问题" } });
    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));
    expect(screen.queryByLabelText("已引用内容")).not.toBeInTheDocument();
    expect(input).toHaveValue("保留问题");
  });

  it("binds an image edit target without replacing typed text or auto-submitting", async () => {
    const send = vi.fn(async () => undefined);
    const attachment: TurnAttachment & { draftRole: "imageEditTarget" } = {
      name: "generated.png",
      path: "/tmp/generated.png",
      kind: "image",
      previewUrl: "data:image/png;base64,cG5n",
      draftRole: "imageEditTarget",
    };
    const view = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "保留这段草稿" } });

    view.rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedDraft={{ attachments: [attachment], revision: 1 }}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    expect(input).toHaveValue("保留这段草稿");
    expect(
      await screen.findByLabelText("正在编辑这张图：generated.png"),
    ).toBeVisible();
    expect(input).toHaveFocus();
    expect(send).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "把天空改成星空" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const submitted = (
      send.mock.calls as unknown[][]
    )[0]?.[3] as TurnAttachment[];
    expect(submitted[0]).not.toHaveProperty("draftRole");
    expect(screen.queryByLabelText("正在编辑这张图：generated.png")).toBeNull();
  });

  it("upgrades a duplicate attachment into an explicit image edit target", async () => {
    const attachment: TurnAttachment = {
      name: "generated.png",
      path: "/tmp/generated.png",
      kind: "image",
      previewUrl: "data:image/png;base64,cG5n",
    };
    const view = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedAttachments={[attachment]}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    view.rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedAttachments={[attachment]}
        injectedDraft={{
          attachments: [
            { ...attachment, draftRole: "imageEditTarget" } as TurnAttachment,
          ],
          revision: 2,
        }}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    expect(
      await screen.findByLabelText("正在编辑这张图：generated.png"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "移除 generated.png" }));
    expect(screen.queryByLabelText("正在编辑这张图：generated.png")).toBeNull();
  });

  it("injects an annotation prompt and image into the existing draft without submitting", async () => {
    const send = vi.fn(async () => undefined);
    const attachment = {
      name: "generated-annotated.png",
      path: "/tmp/generated-annotated.png",
      kind: "image" as const,
      previewUrl: "data:image/png;base64,cG5n",
    };
    const view = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    view.rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        injectedDraft={{
          attachments: [attachment],
          prompt: "把红框中的苹果换成香蕉，其他不要改",
          revision: 1,
        }}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    expect(await screen.findByLabelText("发送消息")).toHaveValue(
      "把红框中的苹果换成香蕉，其他不要改",
    );
    expect(
      screen.getByRole("img", { name: "generated-annotated.png 缩略图" }),
    ).toBeVisible();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps follow-up submission and a separate stop action while a Turn is running", async () => {
    const interrupt = vi.fn();
    const send = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onInterrupt={interrupt}
        onPrewarm={vi.fn()}
        onSend={send}
        running
      />,
    );

    expect(screen.getByLabelText("发送消息")).toHaveAttribute(
      "placeholder",
      "要求后续变更",
    );
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "先调整结论" },
    });
    fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith("先调整结论", [], [], "high", "ask"),
    );
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it("exposes only Default Permissions and Full Access and normalizes legacy auto review", async () => {
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPermissionMode="auto"
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "默认权限" }));

    await waitFor(() => {
      expect(
        screen.getByRole("menuitemradio", { name: /^默认权限/ }),
      ).toBeVisible();
    });
    expect(
      screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitemradio", { name: /^替我审批/ }),
    ).not.toBeInTheDocument();
  });

  it("keeps Default Permissions selected when Full Access is cancelled", async () => {
    const onPermissionModeChange = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPermissionModeChange={onPermissionModeChange}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "默认权限" }));
    await waitFor(() => {
      expect(
        screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
      ).toBeVisible();
    });
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
    );
    expect(
      screen.getByRole("alertdialog", { name: "启用完全访问权限" }),
    ).toBeVisible();
    expect(onPermissionModeChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "默认权限" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onPermissionModeChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "默认权限" })).toBeVisible();
  });

  it("confirms Full Access before persisting and submitting it", async () => {
    const send = vi.fn(async () => undefined);
    const onPermissionModeChange = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPermissionModeChange={onPermissionModeChange}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "默认权限" }));
    await waitFor(() => {
      expect(
        screen.getByRole("menuitemradio", { name: /^默认权限/ }),
      ).toBeVisible();
    });
    expect(
      screen.getByRole("menuitemradio", { name: /^默认权限/ }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("menuitemradio", { name: /^默认权限/ }),
    ).toHaveAttribute("data-checked");
    expect(
      screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
    ).toHaveAttribute("data-unchecked");
    expect(
      screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitemradio", { name: /^替我审批/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /^完全访问权限/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "启用完全访问权限" }));
    expect(onPermissionModeChange).toHaveBeenCalledWith({
      mode: "fullAccess",
      dangerousAccessConfirmed: true,
    });
    expect(screen.getByRole("button", { name: "完全访问权限" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "检查项目" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "检查项目",
        [],
        [],
        "high",
        "fullAccess",
      ),
    );
  });

  it("restores Full Access without a dialog and returns directly to Default Permissions", async () => {
    const onPermissionModeChange = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPermissionMode="fullAccess"
        onPermissionModeChange={onPermissionModeChange}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "完全访问权限" }));
    await waitFor(() => {
      expect(
        screen.getByRole("menuitemradio", { name: /^默认权限/ }),
      ).toBeVisible();
    });
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^默认权限/ }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onPermissionModeChange).toHaveBeenCalledWith({ mode: "ask" });
    expect(screen.getByRole("button", { name: "默认权限" })).toBeVisible();
  });

  it("adopts a permission default loaded after the Composer mounts", () => {
    const view = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPermissionMode="auto"
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    view.rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPermissionMode="fullAccess"
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "完全访问权限" })).toBeVisible();
  });

  it("can hide the add-content button without disabling dropped attachment support", async () => {
    const imported = vi.fn(async () => [
      {
        name: "会议逐字稿.md",
        path: "/fixture/会议逐字稿.md",
        kind: "file" as const,
      },
    ]);
    const { container } = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onImportAttachments={imported}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
        showAddButton={false}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "添加内容" }),
    ).not.toBeInTheDocument();
    const form = container.querySelector("form.composer");
    const file = new File(["minutes"], "会议逐字稿.md", {
      type: "text/markdown",
    });
    fireEvent.drop(form!, { dataTransfer: { files: [file] } });

    await waitFor(() =>
      expect(imported).toHaveBeenCalledWith(
        [file],
        undefined,
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          accept: expect.any(Function),
        }),
      ),
    );
    expect(await screen.findByText("会议逐字稿.md")).toBeVisible();
  });

  it("removes the redundant Agent label while keeping policy, model, effort, and context", () => {
    const selectModel = vi.fn();
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        models={[
          {
            modelId: "deepseek/deepseek-v4-pro",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Pro",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
          {
            modelId: "deepseek/deepseek-flash",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Flash",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
        ]}
        onModelChange={selectModel}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
        selectedModelId="deepseek/deepseek-v4-pro"
        placementValue={{
          type: "task",
          projectId: "project-1",
          taskId: "task-1",
        }}
        projects={[
          {
            id: "project-1",
            name: "Alpha",
            root: "D:/workspace",
            createdAt: 1,
            updatedAt: 2,
          },
        ]}
        tasksByProject={{
          "project-1": [
            {
              id: "task-1",
              projectId: "project-1",
              parentTaskId: null,
              title: "workspace",
              archivedAt: null,
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        }}
      />,
    );

    expect(
      screen.queryByRole("tab", { name: "Catalyst" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("tablist", { name: "Agent" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "默认权限" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));
    expect(
      screen.getByRole("menuitemradio", { name: "Pro，长上下文" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("menuitemradio", {
        name: "多模态 flash，默认 · 快速多模态",
      }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("menuitemradio", {
        name: "多模态 flash，默认 · 快速多模态",
      }),
    );
    expect(selectModel).toHaveBeenCalledWith("deepseek/deepseek-flash", "high");
    // Adjustable models default to 高 (high) thinking; the unified effort dropdown reflects it.
    expect(
      screen.getByRole("button", { name: "思考深度：高" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "当前项目：Alpha / workspace" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "当前项目：Alpha / workspace" }),
    );
    expect(
      screen.getByRole("menuitemradio", { name: /workspace/ }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText("Local")).not.toBeInTheDocument();
    expect(screen.getByLabelText("发送消息")).toHaveAttribute(
      "placeholder",
      "描述你想完成的任务",
    );
    expect(screen.getByRole("button", { name: "默认权限" })).toHaveClass(
      "composer-control-pill",
    );
    expect(
      screen
        .getByRole("button", { name: "默认权限" })
        .querySelector(".composer-control-label"),
    ).toHaveTextContent("默认权限");
  });

  it("submits an adjustable DeepSeek reasoning effort with the Turn", async () => {
    const send = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        models={[
          {
            modelId: "deepseek/deepseek-v4-pro",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Pro",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
            supportedReasoningEfforts: ["high", "max"],
            defaultReasoningEffort: "high",
          },
        ]}
        onPrewarm={vi.fn()}
        onSend={send}
        selectedModelId="deepseek/deepseek-v4-pro"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /思考深度：/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最高" }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "深入分析" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith("深入分析", [], [], "max", "ask"),
    );
  });

  it("shows and submits the reserved deck model's fixed high effort", async () => {
    const send = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        models={[
          {
            modelId: "openai/gpt-5.6-sol",
            modelProvider: "catalyst",
            displayName: "GPT-5.6 Sol",
            providerId: "openai",
            providerDisplayName: "OpenAI",
          },
        ]}
        onPrewarm={vi.fn()}
        onSend={send}
        selectedModelId="openai/gpt-5.6-sol"
      />,
    );

    const fixedEffort = screen.getByRole("button", { name: "思考深度：高" });
    expect(fixedEffort).toBeDisabled();
    expect(fixedEffort).toHaveAttribute("data-fixed");
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "只回复 OK" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith("只回复 OK", [], [], "high", "ask"),
    );
  });

  it("keeps model changes responsive and renders only a safe action on failure", async () => {
    const selectModel = vi.fn(async () => {
      throw {
        code: "model_unavailable",
        message: "raw Provider failure",
        action: "刷新 Provider 后重试。",
      };
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        models={[
          {
            modelId: "deepseek/deepseek-v4-pro",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Pro",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
          {
            modelId: "deepseek/deepseek-flash",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Flash",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
        ]}
        onModelChange={selectModel}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
        selectedModelId="deepseek/deepseek-v4-pro"
      />,
    );
    const picker = screen.getByRole("button", { name: "当前模型：Pro" });
    fireEvent.click(picker);
    fireEvent.click(
      screen.getByRole("menuitemradio", {
        name: "多模态 flash，默认 · 快速多模态",
      }),
    );

    expect(
      screen.getByRole("button", { name: "当前模型：多模态 flash" }),
    ).toBeDisabled();
    expect(picker).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("正在切换模型");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "刷新 Provider 后重试。",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent(
      "raw Provider failure",
    );
    expect(screen.getByRole("button", { name: "当前模型：Pro" })).toBeEnabled();
    expect(selectModel).toHaveBeenCalledTimes(1);
  });

  it("keeps one Composer menu open and dismisses it outside or with Escape", async () => {
    render(
      <Composer
        capabilities={[{ id: "audit-xls", version: "1.0.3", kind: "skill" }]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "默认权限" }));
    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "权限模式" })).toBeVisible();
    });
    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    expect(
      screen.queryByRole("menu", { name: "权限模式" }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: "本次使用的技能" }),
      ).toBeVisible();
    });

    fireEvent.click(screen.getByLabelText("发送消息"));
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "本次使用的技能" }),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "默认权限" }));
    await waitFor(() => {
      expect(screen.getByRole("menu", { name: "权限模式" })).toBeVisible();
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("menu", { name: "权限模式" }),
    ).not.toBeInTheDocument();
  });

  it("submits the prompt with exact selected Skill releases for one submission only", async () => {
    const send = vi.fn(async () => undefined);
    const prewarm = vi.fn(async () => undefined);
    const onDraftChange = vi.fn();
    render(
      <Composer
        capabilities={[{ id: "skill-1", version: "1.2.3", kind: "skill" }]}
        disabled={false}
        focusRevision={0}
        onDraftChange={onDraftChange}
        onPrewarm={prewarm}
        onSend={send}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "skill-1" }));
    await waitFor(() =>
      expect(prewarm).toHaveBeenCalledWith([
        { id: "skill-1", version: "1.2.3" },
      ]),
    );
    await screen.findByText("Skill 已就绪");
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "hello Cata" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "hello Cata",
        [{ id: "skill-1", version: "1.2.3" }],
        [],
        "high",
        "ask",
      ),
    );
    expect(screen.getByRole("button", { name: "技能" })).toBeInTheDocument();
    expect(screen.queryByText("Skill 已就绪")).not.toBeInTheDocument();
    expect(onDraftChange.mock.lastCall?.[0].skills).toEqual([]);
  });

  it("restores the manually selected Skill when the submission fails", async () => {
    const send = vi.fn(async () => {
      throw new Error("send failed");
    });
    const onDraftChange = vi.fn();
    render(
      <Composer
        capabilities={[{ id: "skill-1", version: "1.2.3", kind: "skill" }]}
        disabled={false}
        focusRevision={0}
        onDraftChange={onDraftChange}
        onPrewarm={vi.fn(async () => undefined)}
        onSend={send}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "skill-1" }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "hello Cata" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(
      await screen.findByRole("button", { name: "技能，已选 1 个" }),
    ).toBeInTheDocument();
    expect(onDraftChange.mock.lastCall?.[0].skills).toEqual([
      { id: "skill-1", version: "1.2.3" },
    ]);
  });

  it("keeps a required initial Skill selected, prewarmed, and first on submit", async () => {
    const send = vi.fn(async () => undefined);
    const prewarm = vi.fn(async () => undefined);
    const initialSkills = [{ id: "meeting-minute", version: "1.0.0" }];
    const view = render(
      <Composer
        capabilities={[
          { id: "meeting-minute", version: "1.0.0", kind: "skill" },
          { id: "extra", version: "2.0.0", kind: "skill" },
        ]}
        disabled={false}
        focusRevision={0}
        initialSkills={initialSkills}
        lockedSkillIds={["meeting-minute"]}
        onPrewarm={prewarm}
        onSend={send}
        showContext={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "技能，已选 1 个" }));
    const required = screen.getByRole("checkbox", { name: "meeting-minute" });
    expect(required).toBeChecked();
    expect(required).toBeDisabled();
    await waitFor(() => expect(prewarm).toHaveBeenCalledWith(initialSkills));

    fireEvent.click(screen.getByRole("checkbox", { name: "extra" }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "整理会议纪要" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "整理会议纪要",
        [
          { id: "meeting-minute", version: "1.0.0" },
          { id: "extra", version: "2.0.0" },
        ],
        [],
        "high",
        "ask",
      ),
    );
    expect(
      await screen.findByRole("button", { name: "技能，已选 1 个" }),
    ).toBeInTheDocument();

    view.rerender(
      <Composer
        capabilities={[
          { id: "meeting-minute", version: "1.0.0", kind: "skill" },
          { id: "extra", version: "2.0.0", kind: "skill" },
        ]}
        disabled={false}
        focusRevision={1}
        initialSkills={initialSkills}
        lockedSkillIds={["meeting-minute"]}
        onPrewarm={prewarm}
        onSend={send}
        showContext={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "技能，已选 1 个" }));
    expect(
      screen.getByRole("checkbox", { name: "meeting-minute" }),
    ).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "extra" })).not.toBeChecked();
  });

  it("shows a fixed PPT Pro Skill while hiding every model control", async () => {
    const send = vi.fn(async () => undefined);
    const prewarm = vi.fn(async () => undefined);
    const pptProSkill = [{ id: "catalyst-ppt-pro", version: "7.4.2" }];
    render(
      <Composer
        capabilities={[
          { id: "catalyst-ppt-pro", version: "7.4.2", kind: "skill" },
          { id: "extra", version: "2.0.0", kind: "skill" },
        ]}
        disabled={false}
        fixedSkillLabel="PPT Pro"
        focusRevision={0}
        initialSkills={pptProSkill}
        lockedSkillIds={["catalyst-ppt-pro"]}
        models={[pptProModel]}
        onPrewarm={prewarm}
        onSend={send}
        selectedModelId={pptProModel.modelId}
        showModel={false}
        showReasoning={false}
        showSkillPicker={false}
      />,
    );

    expect(screen.getByLabelText("固定技能：PPT Pro")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /技能/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /当前模型/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("配置 Provider 与凭据")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "默认权限" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /思考深度/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加内容" })).toBeVisible();
    await waitFor(() => expect(prewarm).toHaveBeenCalledWith(pptProSkill));

    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "补充竞争格局" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "补充竞争格局",
        pptProSkill,
        [],
        "high",
        "ask",
      ),
    );
  });

  it("adds files through the shared picker and submits exact attachment descriptors", async () => {
    const send = vi.fn(async () => undefined);
    const pick = vi.fn(async () => [
      { name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" as const },
      {
        name: "chart.png",
        path: "/tmp/chart.png",
        kind: "image" as const,
        previewUrl: "data:image/png;base64,cG5n",
      },
    ]);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPickAttachments={pick}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByText("brief.pdf")).toBeVisible();
    expect(screen.getByText("chart.png")).toBeVisible();
    expect(
      screen
        .getByTitle("brief.pdf")
        .closest(".composer-context-chip")
        ?.querySelector('[data-file-icon="pdf"]'),
    ).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "chart.png 缩略图" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "review" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "review",
        [],
        [
          { name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" },
          { name: "chart.png", path: "/tmp/chart.png", kind: "image" },
        ],
        "high",
        "ask",
      ),
    );
  });

  it("clears the draft immediately and restores it when submission fails", async () => {
    let reject!: (error: Error) => void;
    const send = vi.fn(
      () =>
        new Promise<void>((_resolve, rejectPromise) => {
          reject = rejectPromise;
        }),
    );
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "keep this draft" } });

    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(input).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "正在处理上一条消息" }),
    ).toBeDisabled();
    expect(document.querySelector(".send-spinner")).not.toBeInTheDocument();
    reject(new Error("failed"));
    await waitFor(() => expect(input).toHaveValue("keep this draft"));
  });

  it("sends with Enter and keeps Shift+Enter for a newline", async () => {
    const send = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={send}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "send with enter" } });

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "send with enter",
        [],
        [],
        "high",
        "ask",
      ),
    );
  });

  it("keeps the selection and draft when advisory prewarm fails", async () => {
    const prewarm = vi.fn(async () => {
      throw new LocalApiError(503, {
        code: "private_skill_authorization_unavailable",
        message: "The selected Private Skill could not be prepared.",
        action: "Reconnect the Runtime and retry preparing the Skill.",
        diagnostic: {
          source: "runtime",
          rawCode: "SKILL_PREWARM_REJECTED",
          rawMessage: "capability session expired during prewarm",
          rawAction: null,
        },
      });
    });
    const send = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[{ id: "skill-1", version: "1.2.3", kind: "skill" }]}
        disabled={false}
        focusRevision={0}
        onPrewarm={prewarm}
        onSend={send}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "keep draft" } });
    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "skill-1" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveAttribute(
        "data-error-code",
        "private_skill_authorization_unavailable",
      ),
    );
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(
      "capability session expired during prewarm",
    );
    expect(input).toHaveValue("keep draft");
    expect(screen.getByRole("checkbox", { name: "skill-1" })).toBeChecked();
    expect(send).not.toHaveBeenCalled();
  });

  it("returns focus immediately when a new conversation is requested", () => {
    const { rerender } = render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    const input = screen.getByLabelText("发送消息");
    input.blur();
    expect(input).not.toHaveFocus();

    rerender(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={1}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    expect(input).toHaveFocus();
  });

  it("clears one-turn Skill selection when conversation focus changes", async () => {
    const prewarm = vi.fn(async () => undefined);
    const { rerender } = render(
      <Composer
        capabilities={[{ id: "skill-1", version: "1.2.3", kind: "skill" }]}
        disabled={false}
        focusRevision={0}
        onPrewarm={prewarm}
        onSend={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "skill-1" }));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "skill-1" })).toBeChecked(),
    );

    rerender(
      <Composer
        capabilities={[{ id: "skill-1", version: "1.2.3", kind: "skill" }]}
        disabled={false}
        focusRevision={1}
        onPrewarm={prewarm}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    expect(screen.getByRole("checkbox", { name: "skill-1" })).not.toBeChecked();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("hides the workspace row for an active conversation", () => {
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
        showContext={false}
      />,
    );

    expect(screen.queryByLabelText("运行上下文")).not.toBeInTheDocument();
  });

  it("can hide the Skill picker for a restricted product surface", () => {
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
        showSkillPicker={false}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "技能" }),
    ).not.toBeInTheDocument();
  });

  it("imports dropped files and pasted images and renders image thumbnails", async () => {
    const onSend = vi.fn(async () => undefined);
    const dropped = new File(["hello"], "notes.txt", { type: "text/plain" });
    const pasted = new File(["png"], "clipboard.png", { type: "image/png" });
    const importAttachments = vi.fn(async (files: File[]) =>
      files.map((file) => ({
        name: file.name,
        path: `/tmp/${file.name}`,
        kind: file.type.startsWith("image/")
          ? ("image" as const)
          : ("file" as const),
        previewUrl: file.type.startsWith("image/")
          ? "data:image/png;base64,cG5n"
          : undefined,
      })),
    );
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onImportAttachments={importAttachments}
        onPrewarm={vi.fn()}
        onSend={onSend}
      />,
    );

    const composer = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form");
    expect(composer).not.toBeNull();
    fireEvent.drop(composer!, { dataTransfer: { files: [dropped] } });
    await screen.findByTitle("notes.txt");
    fireEvent.paste(screen.getByRole("textbox", { name: "发送消息" }), {
      clipboardData: { files: [pasted] },
    });
    expect(
      await screen.findByRole("img", { name: "clipboard.png 缩略图" }),
    ).toHaveAttribute("src", "data:image/png;base64,cG5n");

    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "summarize" },
    });
    fireEvent.submit(composer!);
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        "summarize",
        [],
        [
          { name: "notes.txt", path: "/tmp/notes.txt", kind: "file" },
          { name: "clipboard.png", path: "/tmp/clipboard.png", kind: "image" },
        ],
        "high",
        "ask",
      ),
    );
  });

  it.each(["drop", "paste"] as const)(
    "imports all file types exposed only as items on %s",
    async (method) => {
      const files = [
        "资料.zip",
        "backup.7z",
        "brief.pdf",
        "table.xlsx",
        "video.mp4",
        "unknown",
        "empty.bin",
      ].map((name) => new File(name === "empty.bin" ? [] : ["content"], name));
      const importAttachments = vi.fn(async (selected: File[]) =>
        selected.map((file) => ({
          name: file.name,
          path: `/tmp/${file.name}`,
          kind: "file" as const,
        })),
      );
      render(
        <Composer
          capabilities={[]}
          disabled={false}
          focusRevision={0}
          onImportAttachments={importAttachments}
          onPrewarm={vi.fn()}
          onSend={vi.fn()}
        />,
      );
      const form = screen
        .getByRole("textbox", { name: "发送消息" })
        .closest("form")!;
      const transfer = {
        files: [],
        types: [],
        dropEffect: "none",
        items: [
          { kind: "string", getAsFile: () => null },
          ...files.map((file) => ({ kind: "file", getAsFile: () => file })),
        ],
      };
      if (method === "drop") {
        fireEvent.dragOver(form, { dataTransfer: transfer });
        expect(transfer.dropEffect).toBe("copy");
        fireEvent.drop(form, { dataTransfer: transfer });
      } else {
        // Paste anywhere in the attachment surface, including the toolbar.
        fireEvent.paste(screen.getByRole("button", { name: "添加内容" }), {
          clipboardData: transfer,
        });
      }
      await waitFor(() =>
        expect(importAttachments).toHaveBeenCalledExactlyOnceWith(
          files,
          method === "paste" ? "paste" : undefined,
          expect.objectContaining({
            signal: expect.any(AbortSignal),
            accept: expect.any(Function),
          }),
        ),
      );
      for (const file of files)
        expect(await screen.findByTitle(file.name)).toBeInTheDocument();
    },
  );

  it.each([
    { disabled: false, attachmentInputEnabled: true },
    { disabled: true, attachmentInputEnabled: true },
    { disabled: false, attachmentInputEnabled: false },
  ])(
    "preserves text paste and respects attachment availability: %j",
    (options) => {
      const importAttachments = vi.fn();
      render(
        <Composer
          capabilities={[]}
          {...options}
          focusRevision={0}
          onImportAttachments={importAttachments}
          onPrewarm={vi.fn()}
          onSend={vi.fn()}
        />,
      );
      const form = screen
        .getByRole("textbox", { name: "发送消息" })
        .closest("form")!;
      const textPaste = createEvent.paste(form, {
        clipboardData: {
          files: [],
          types: ["text/plain"],
          items: [{ kind: "string" }],
        },
      });
      fireEvent(form, textPaste);
      expect(textPaste.defaultPrevented).toBe(false);
      if (options.disabled || !options.attachmentInputEnabled) {
        const file = new File(["zip"], "资料.zip");
        fireEvent.paste(form, { clipboardData: { files: [file] } });
        fireEvent.drop(form, {
          dataTransfer: { types: ["Files"], files: [file] },
        });
      }
      expect(importAttachments).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["paste", true],
    ["paste", false],
    ["file", true],
    ["directory", false],
  ] as const)(
    "waits for %s import before sending and clears pending state (success=%s)",
    async (source, success) => {
      let resolve!: (files: TurnAttachment[]) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<TurnAttachment[]>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const onSend = vi.fn(async () => undefined);
      render(
        <Composer
          capabilities={[]}
          disabled={false}
          focusRevision={0}
          onImportAttachments={() => pending}
          onPickAttachments={() => pending}
          onPickDirectories={() => pending}
          onPrewarm={vi.fn()}
          onSend={onSend}
        />,
      );
      const input = screen.getByRole("textbox", { name: "发送消息" });
      fireEvent.change(input, { target: { value: "查看资料" } });
      if (source === "paste") {
        fireEvent.paste(input, {
          clipboardData: { files: [new File(["zip"], "资料.zip")] },
        });
      } else {
        fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
        fireEvent.click(
          screen.getByRole("menuitem", {
            name: source === "file" ? "添加文件" : "添加文件夹",
          }),
        );
      }
      expect(screen.getByText("正在添加文件，请稍候…")).toBeVisible();
      expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
      fireEvent.submit(input.closest("form")!);
      expect(onSend).not.toHaveBeenCalled();
      if (success)
        resolve([{ name: "资料.zip", path: "/tmp/资料.zip", kind: "file" }]);
      else reject(new Error("source unavailable"));
      await waitFor(() =>
        expect(
          screen.queryByText("正在添加文件，请稍候…"),
        ).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
      if (success) expect(screen.getByTitle("资料.zip")).toBeInTheDocument();
      else expect(screen.queryByTitle("资料.zip")).not.toBeInTheDocument();
    },
  );

  it.each(["reset", "unmount"] as const)(
    "cancels a pending import on %s without accepting its late result",
    async (action) => {
      let finish!: (files: TurnAttachment[]) => void;
      const pending = new Promise<TurnAttachment[]>((resolve) => {
        finish = resolve;
      });
      let signal: AbortSignal | undefined;
      let accept: ((files: TurnAttachment[]) => boolean) | undefined;
      const onImportAttachments = vi.fn((_files, _source, options) => {
        signal = options?.signal;
        accept = options?.accept;
        return pending;
      });
      const props = {
        capabilities: [],
        disabled: false,
        onImportAttachments,
        onPrewarm: vi.fn(),
        onSend: vi.fn(),
      };
      const view = render(<Composer {...props} focusRevision={0} />);
      fireEvent.paste(screen.getByRole("textbox", { name: "发送消息" }), {
        clipboardData: { files: [new File(["zip"], "late.zip")] },
      });
      await waitFor(() => expect(onImportAttachments).toHaveBeenCalledOnce());
      if (action === "reset")
        view.rerender(<Composer {...props} focusRevision={1} />);
      else view.unmount();
      expect(signal?.aborted).toBe(true);
      const files: TurnAttachment[] = [
        { name: "late.zip", path: "/tmp/late.zip", kind: "file" },
      ];
      expect(accept?.(files)).toBe(false);
      finish(files);
      await pending;
      expect(screen.queryByTitle("late.zip")).not.toBeInTheDocument();
    },
  );

  it("declines staging when the draft attachment limit is already full", async () => {
    let accepted: boolean | undefined;
    const onImportAttachments = vi.fn(async (_files, _source, options) => {
      const selected: TurnAttachment[] = [
        { name: "extra.zip", path: "/tmp/extra.zip", kind: "file" },
      ];
      accepted = options?.accept?.(selected);
      return accepted ? selected : [];
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        maximumAttachmentLeaves={1}
        injectedAttachments={[
          { name: "keep.zip", path: "/tmp/keep.zip", kind: "file" },
        ]}
        onImportAttachments={onImportAttachments}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    fireEvent.paste(screen.getByRole("textbox", { name: "发送消息" }), {
      clipboardData: { files: [new File(["zip"], "extra.zip")] },
    });
    await waitFor(() => expect(accepted).toBe(false));
    expect(screen.getByTitle("keep.zip")).toBeInTheDocument();
    expect(screen.queryByTitle("extra.zip")).not.toBeInTheDocument();
    expect(screen.getByText("每轮最多添加 1 个附件文件。")).toBeVisible();
  });

  it("turns dragged project files and directories into ordinary attachments", async () => {
    const inspectAttachment = vi.fn();
    const inspectAttachments = vi.fn(async (paths: string[]) =>
      paths.map((path) =>
        path.endsWith("docs")
          ? {
              name: "docs",
              path,
              kind: "file" as const,
              entryKind: "directory" as const,
              files: [
                {
                  name: "guide.md",
                  path: `${path}/guide.md`,
                  kind: "file" as const,
                },
              ],
            }
          : {
              name: "README.md",
              path,
              kind: "file" as const,
              entryKind: "file" as const,
            },
      ),
    );
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onInspectAttachment={inspectAttachment}
        onInspectAttachments={inspectAttachments}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    const composer = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form");
    const paths = ["D:/private/catalyst/README.md", "D:/private/catalyst/docs"];
    const transfer = {
      files: [],
      getData: vi.fn(() => JSON.stringify({ paths, version: 1 })),
      types: ["application/x-catalyst-project-entries"],
    };

    fireEvent.dragOver(composer!, { dataTransfer: transfer });
    fireEvent.drop(composer!, { dataTransfer: transfer });

    await waitFor(() => expect(inspectAttachments).toHaveBeenCalledOnce());
    expect(inspectAttachments).toHaveBeenCalledWith(paths);
    expect(inspectAttachment).not.toHaveBeenCalled();
    expect(screen.getByTitle("README.md")).toBeVisible();
    expect(screen.getByTitle("docs")).toBeVisible();
    expect(
      screen
        .getByTitle("README.md")
        .closest(".composer-context-chip")
        ?.querySelector('[data-file-icon="markdown"]'),
    ).toBeInTheDocument();
    expect(
      screen
        .getByTitle("docs")
        .closest(".composer-context-chip")
        ?.querySelector('[data-file-icon="folder"]'),
    ).toBeInTheDocument();
  });

  it("surfaces aggregate admission failures from a dragged project path batch", async () => {
    const inspectAttachments = vi.fn(async () => {
      throw new LocalApiError(0, {
        action: "Remove attachments until the total is within the limit.",
        code: "attachment_aggregate_size_limit_exceeded",
        message: "Selected attachments must total 256 MiB or less.",
        retryable: false,
      });
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onInspectAttachments={inspectAttachments}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    const composer = screen
      .getByRole("textbox", { name: "发送消息" })
      .closest("form");
    const paths = ["/project/large-a.bin", "/project/large-b.bin"];
    const transfer = {
      files: [],
      getData: vi.fn(() => JSON.stringify({ paths, version: 1 })),
      types: ["application/x-catalyst-project-entries"],
    };

    fireEvent.drop(composer!, { dataTransfer: transfer });

    const alert = await screen.findByRole("alert");
    expect(inspectAttachments).toHaveBeenCalledOnce();
    expect(inspectAttachments).toHaveBeenCalledWith(paths);
    expect(alert).toHaveAttribute(
      "data-error-code",
      "attachment_aggregate_size_limit_exceeded",
    );
    expect(alert).toHaveTextContent("所选附件总大小不能超过 256 MiB。");
    expect(alert).not.toHaveTextContent(
      "Selected attachments must total 256 MiB or less.",
    );
    expect(screen.queryByTitle("large-a.bin")).not.toBeInTheDocument();
  });

  it("shows an external directory once and expands its files for the Turn request", async () => {
    const onSend = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPickDirectories={vi.fn(async () => [
          {
            name: "research",
            path: "/tmp/research",
            kind: "file" as const,
            entryKind: "directory" as const,
            files: [
              {
                name: "a.md",
                path: "/tmp/research/a.md",
                kind: "file" as const,
              },
              {
                name: "chart.png",
                path: "/tmp/research/chart.png",
                kind: "image" as const,
              },
            ],
          },
        ])}
        onPrewarm={vi.fn()}
        onSend={onSend}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    expect(await screen.findByTitle("research")).toBeVisible();
    expect(screen.queryByText("a.md")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "read folder" },
    });
    fireEvent.submit(
      screen.getByRole("textbox", { name: "发送消息" }).closest("form")!,
    );
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        "read folder",
        [],
        [
          {
            name: "research",
            path: "/tmp/research",
            kind: "file",
            entryKind: "directory",
            files: [
              { name: "a.md", path: "/tmp/research/a.md", kind: "file" },
              {
                name: "chart.png",
                path: "/tmp/research/chart.png",
                kind: "image",
              },
            ],
          },
        ],
        "high",
        "ask",
      ),
    );
  });

  /**
   * 证明：把手拖动、键盘调整与复位怎样改写 --composer-input-min 及其持久化。
   * 类别：核心回归（Renderer component/UI）。
   * Fixture owner / 隔离：本组拥有 localStorage 与手工 pointer 坐标；每例清空存储。
   * 触发：把手接线、高度偏好模块或复位语义变化。
   * 不证明：field-sizing 的真实增高、真实窗口几何，以及各界面样式表里的起步高度。
   */
  describe("input height", () => {
    const handle = () =>
      screen.getByRole("separator", { name: "调整输入框高度" });
    const inputMinHeight = () =>
      handle().closest("form")!.style.getPropertyValue("--composer-input-min");
    const drag = (fromY: number, toY: number) => {
      fireEvent.pointerDown(handle(), { clientY: fromY, pointerId: 1 });
      fireEvent.pointerMove(window, { clientY: toY, pointerId: 1 });
      fireEvent.pointerUp(window, { clientY: toY, pointerId: 1 });
    };

    const renderComposer = (disabled = false) =>
      render(
        <Composer
          capabilities={[]}
          disabled={disabled}
          focusRevision={0}
          onPrewarm={vi.fn()}
          onSend={vi.fn(async () => undefined)}
        />,
      );

    afterEach(() => localStorage.clear());

    it("raises the resting height by the dragged distance and remembers it", () => {
      const view = renderComposer();

      drag(500, 400);

      expect(inputMinHeight()).toBe("144px");
      expect(handle()).toHaveAttribute("aria-valuenow", "144");

      view.unmount();
      renderComposer();

      expect(inputMinHeight()).toBe("144px");
    });

    it("stops a drag at the height the stylesheet is able to render", () => {
      renderComposer();
      const limit = Math.round(window.innerHeight * 0.6);

      drag(900, -600);

      expect(inputMinHeight()).toBe(`${limit}px`);
    });

    it("never drags below a single row", () => {
      renderComposer();

      drag(400, 900);

      expect(inputMinHeight()).toBe("44px");
    });

    it("restores the default height on a double click and forgets the preference", () => {
      renderComposer();
      drag(500, 300);
      expect(inputMinHeight()).toBe("244px");

      fireEvent.doubleClick(handle());

      // Nothing inline is left, so the surface stylesheet owns the height again.
      expect(inputMinHeight()).toBe("");
      expect(
        localStorage.getItem("catalyst.composer.input-height.v1"),
      ).toBeNull();
    });

    it("adjusts the height from the keyboard", () => {
      renderComposer();
      const limit = Math.round(window.innerHeight * 0.6);

      fireEvent.keyDown(handle(), { key: "ArrowUp" });
      expect(inputMinHeight()).toBe("60px");

      fireEvent.keyDown(handle(), { key: "ArrowDown" });
      expect(inputMinHeight()).toBe("44px");

      fireEvent.keyDown(handle(), { key: "End" });
      expect(inputMinHeight()).toBe(`${limit}px`);

      fireEvent.keyDown(handle(), { key: "Home" });
      expect(inputMinHeight()).toBe("44px");
    });

    it("leaves the resting height to the stylesheet until one is chosen", () => {
      renderComposer();

      expect(inputMinHeight()).toBe("");
    });

    it("keeps a click that never moved from becoming a height choice", () => {
      renderComposer();

      fireEvent.pointerDown(handle(), { clientY: 500, pointerId: 1 });
      fireEvent.pointerUp(window, { clientY: 500, pointerId: 1 });

      expect(inputMinHeight()).toBe("");
      expect(
        localStorage.getItem("catalyst.composer.input-height.v1"),
      ).toBeNull();
    });

    it("releases the drag when the pointer is cancelled", () => {
      renderComposer();

      fireEvent.pointerDown(handle(), { clientY: 500, pointerId: 1 });
      fireEvent.pointerMove(window, { clientY: 400, pointerId: 1 });
      fireEvent.pointerCancel(window, { clientY: 400, pointerId: 1 });
      // A move after the cancel must no longer reach the composer.
      fireEvent.pointerMove(window, { clientY: 200, pointerId: 1 });

      expect(inputMinHeight()).toBe("144px");
    });

    it("hides the handle while the composer is disabled", () => {
      renderComposer(true);

      expect(
        screen.queryByRole("separator", { name: "调整输入框高度" }),
      ).not.toBeInTheDocument();
    });
  });
});
