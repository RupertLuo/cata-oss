import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PendingInteraction } from "../../local-backend/contracts";
import { InteractionCard } from "./InteractionCard";

const base = {
  id: "interaction-1",
  threadId: "thread-1",
  turnId: "turn-1",
  itemId: "item-1",
  expiresAtMs: Date.now() + 60_000,
} as const;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("InteractionCard", () => {
  it("focuses the first approval action and responds at most once", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "commandApproval",
          command: "cargo test",
          requestedNetwork: true,
          writePaths: ["D:\\reports"],
          approvalChoices: [
            { id: "decline", label: "Decline" },
            {
              id: "acceptWithExecpolicyAmendment",
              label: "Allow this command pattern",
              persistenceScope: "execPolicy",
              persistenceMatch: {
                type: "execPolicy",
                pattern: ["cargo", "test", "--workspace"],
              },
            },
            {
              id: "applyNetworkPolicyAmendment",
              label: "Apply network policy",
              persistenceScope: "networkPolicy",
              persistenceMatch: {
                type: "networkPolicy",
                host: "crates.io",
                action: "allow",
              },
            },
          ],
        }}
        onRespond={respond}
      />,
    );

    const decline = screen.getByRole("button", { name: "拒绝" });
    expect(screen.getByText("允许运行此命令？")).toBeVisible();
    const details = screen.getByText("查看命令详情").closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(
      screen.queryByRole("button", { name: "允许" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "始终允许此命令" })).toHaveClass(
      "secondary-button",
    );
    expect(
      screen.getByText("匹配命令：cargo test --workspace"),
    ).toBeInTheDocument();
    expect(screen.getByText("网络规则：允许 crates.io")).toBeInTheDocument();
    expect(screen.getByText("网络访问")).toBeInTheDocument();
    expect(screen.getByText("D:\\reports")).toBeInTheDocument();
    expect(decline).toHaveFocus();
    fireEvent.click(decline);
    fireEvent.click(decline);

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByRole("button", { name: "拒绝" }),
    ).not.toBeInTheDocument();
  });

  it("emphasizes only one-time approval and preserves persistent decision ids", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "commandApproval",
          command: "Get-Location",
          approvalChoices: [
            { id: "cancel", label: "Cancel" },
            {
              id: "acceptWithExecpolicyAmendment",
              label: "Allow this command pattern",
              persistenceScope: "execPolicy",
              persistenceMatch: {
                type: "execPolicy",
                pattern: ["Get-Location"],
              },
            },
            { id: "accept", label: "Allow once" },
          ],
        }}
        onRespond={respond}
      />,
    );

    expect(screen.getByRole("button", { name: "允许一次" })).toHaveClass(
      "primary-button",
    );
    const persistent = screen.getByRole("button", { name: "始终允许此命令" });
    expect(persistent).toHaveClass("secondary-button");
    expect(persistent).not.toHaveClass("primary-button");

    fireEvent.click(persistent);
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "approval",
        decision: "acceptWithExecpolicyAmendment",
      }),
    );
  });

  it("renders advertised choices and Other as a selection with free-form input", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "userInput",
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Pick one",
              isOther: true,
              isSecret: false,
              options: [
                { label: "A", description: "first" },
                { label: "B", description: "second" },
              ],
            },
          ],
        }}
        onRespond={respond}
      />,
    );

    const firstOption = screen.getByRole("radio", { name: /A/ });
    expect(firstOption).toHaveAttribute("data-catalyst-radio");
    expect(firstOption).toHaveFocus();
    fireEvent.click(screen.getByRole("radio", { name: "其他" }));
    fireEvent.change(screen.getByRole("textbox", { name: "其他回答" }), {
      target: { value: "custom" },
    });
    expect(screen.getByRole("textbox", { name: "其他回答" })).toHaveAttribute(
      "data-catalyst-input",
    );
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "userInput",
        answers: { choice: ["custom"] },
      }),
    );
  });

  it("keeps secret free-form answers in password controls and cancels without forwarding them", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "userInput",
          questions: [
            {
              id: "password",
              header: "Password",
              question: "Enter secret",
              isOther: false,
              isSecret: true,
            },
          ],
        }}
        onRespond={respond}
      />,
    );
    const secret = screen.getByLabelText("Password");
    expect(secret).toHaveAttribute("type", "password");
    fireEvent.change(secret, { target: { value: "sentinel-secret" } });
    fireEvent.keyDown(secret, { key: "Escape" });

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "userInput",
        answers: {},
      }),
    );
    expect(JSON.stringify(respond.mock.calls)).not.toContain("sentinel-secret");
    expect(
      screen.queryByDisplayValue("sentinel-secret"),
    ).not.toBeInTheDocument();
  });

  // Local typed fixtures prove validation/retry and stale-response isolation, not Runtime enablement.
  it("requires all answers, retains them after failure, and prevents duplicate submission", async () => {
    let complete!: () => void;
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error("private transport detail"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          }),
      );
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "userInput",
          questions: [
            {
              id: "audience",
              header: "用途",
              question: "面向谁？",
              isOther: true,
              isSecret: false,
              options: [{ label: "客户", description: "客户汇报" }],
            },
            {
              id: "details",
              header: "补充",
              question: "补充要求",
              isOther: false,
              isSecret: false,
            },
          ],
        }}
        onRespond={respond}
      />,
    );
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "其他" }));
    fireEvent.change(screen.getByRole("textbox", { name: "其他回答" }), {
      target: { value: "   " },
    });
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "其他回答" }), {
      target: { value: "内部讨论" },
    });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(
      screen.queryByRole("textbox", { name: "其他回答" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "补充" })).toHaveFocus();
    const submit = screen.getByRole("button", { name: "提交回答" });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "补充" }), {
      target: { value: "保留来源" },
    });
    expect(respond).not.toHaveBeenCalled();
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "提交失败，回答已保留",
    );
    expect(
      screen.queryByText("private transport detail"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "上一题" }));
    expect(screen.getByRole("textbox", { name: "其他回答" })).toHaveValue(
      "内部讨论",
    );
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(screen.getByRole("textbox", { name: "补充" })).toHaveValue(
      "保留来源",
    );
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    fireEvent.click(screen.getByRole("button", { name: "正在提交…" }));
    expect(respond).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("form", { name: "需要你回答" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await act(async () => complete());
    expect(
      screen.getByRole("region", { name: "已提交的回答" }),
    ).toHaveTextContent("内部讨论");
    expect(screen.getByRole("status")).toHaveTextContent("回答已提交");
    expect(respond).toHaveBeenLastCalledWith({
      type: "userInput",
      answers: {
        audience: ["内部讨论"],
        details: ["保留来源"],
      },
    });
  });

  it("uses number shortcuts without submitting or intercepting text and IME input", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "userInput",
          questions: [
            {
              id: "audience",
              header: "用途",
              question: "面向谁？",
              isOther: true,
              isSecret: false,
              options: [
                { label: "客户", description: "客户汇报" },
                { label: "内部", description: "内部讨论" },
              ],
            },
          ],
        }}
        onRespond={respond}
      />,
    );
    const first = screen.getByRole("radio", { name: /客户/ });
    fireEvent.keyDown(first, { key: "2", isComposing: true });
    expect(screen.getByRole("radio", { name: /内部/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    fireEvent.keyDown(first, { key: "2" });
    expect(screen.getByRole("radio", { name: /内部/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(respond).not.toHaveBeenCalled();
    fireEvent.keyDown(first, { key: "3" });
    const input = screen.getByRole("textbox", { name: "其他回答" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "1" });
    expect(screen.getByRole("radio", { name: "其他" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("does not complete a replacement question when an old submission resolves", async () => {
    let complete!: () => void;
    const respond = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const question: PendingInteraction = {
      ...base,
      kind: "userInput",
      questions: [
        {
          id: "audience",
          header: "用途",
          question: "面向谁？",
          isOther: false,
          isSecret: false,
        },
      ],
    };
    const view = render(
      <InteractionCard interaction={question} onRespond={respond} />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "用途" }), {
      target: { value: "客户" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    view.rerender(
      <InteractionCard
        interaction={{ ...question, id: "replacement" }}
        onRespond={respond}
      />,
    );
    await act(async () => complete());
    expect(screen.getByRole("textbox", { name: "用途" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "提交回答" })).toBeDisabled();
    expect(screen.queryByText("回答已提交")).not.toBeInTheDocument();
  });

  it("redacts secret answers in the submitted summary", async () => {
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "userInput",
          questions: [
            {
              id: "secret",
              header: "凭据",
              question: "提供凭据",
              isOther: false,
              isSecret: true,
            },
          ],
        }}
        onRespond={vi.fn(async () => undefined)}
      />,
    );
    fireEvent.change(screen.getByLabelText("凭据"), {
      target: { value: "summary-secret-sentinel" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    expect(
      await screen.findByRole("region", { name: "已提交的回答" }),
    ).toHaveTextContent("已提供");
    expect(
      screen.queryByText("summary-secret-sentinel"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByDisplayValue("summary-secret-sentinel"),
    ).not.toBeInTheDocument();
  });

  it("grants only the requested permission for the selected scope", async () => {
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "permissionApproval",
          cwd: "D:\\workspace",
          reason: "needs network",
          requestedNetwork: true,
          readPaths: ["D:\\shared"],
        }}
        onRespond={respond}
      />,
    );

    expect(screen.getByText("网络访问")).toBeInTheDocument();
    expect(screen.getByText("D:\\shared")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "本会话允许" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "permission",
        decision: "grant",
        scope: "session",
      }),
    );
  });

  it("submits typed MCP form content and supports explicit cancellation", async () => {
    const respond = vi.fn(async () => undefined);
    const interaction: PendingInteraction = {
      ...base,
      kind: "mcpElicitation",
      serverName: "calendar",
      elicitationMode: "form",
      message: "Choose a date",
      elicitationFields: [
        {
          id: "date",
          title: "Date",
          required: true,
          kind: "text",
          options: [],
        },
        {
          id: "notify",
          title: "Notify",
          required: false,
          kind: "boolean",
          options: [],
        },
        {
          id: "region",
          title: "Region",
          required: true,
          kind: "select",
          options: [{ value: "hk", label: "Hong Kong" }],
        },
      ],
    };
    const { rerender } = render(
      <InteractionCard interaction={interaction} onRespond={respond} />,
    );

    fireEvent.change(screen.getByLabelText("Date"), {
      target: { value: "2026-07-10" },
    });
    const notify = screen.getByRole("checkbox", { name: "Notify" });
    expect(notify).toHaveAttribute("data-catalyst-checkbox");
    fireEvent.click(notify);
    const region = screen.getByRole("combobox", { name: "Region" });
    expect(region).toBeInstanceOf(HTMLButtonElement);
    fireEvent.click(region);
    const hongKong = screen.getByRole("option", { name: "Hong Kong" });
    fireEvent.pointerDown(hongKong, { pointerType: "mouse" });
    fireEvent.click(hongKong);
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "elicitation",
        action: "accept",
        content: { date: "2026-07-10", notify: true, region: "hk" },
      }),
    );

    const cancel = vi.fn(async () => undefined);
    rerender(
      <InteractionCard
        interaction={{ ...interaction, id: "interaction-2" }}
        onRespond={cancel}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(cancel).toHaveBeenCalledWith({
        type: "elicitation",
        action: "cancel",
      }),
    );
  });

  it("initializes MCP defaults and applies pinned input constraints", () => {
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "mcpElicitation",
          serverName: "forms",
          elicitationMode: "form",
          message: "Fill fields",
          elicitationFields: [
            {
              id: "email",
              title: "Email",
              required: true,
              kind: "text",
              options: [],
              minLength: 6,
              maxLength: 40,
              format: "email",
              defaultValue: "dev@example.com",
            },
            {
              id: "count",
              title: "Count",
              required: true,
              kind: "integer",
              options: [],
              minimum: 1,
              maximum: 5,
              defaultValue: 3,
            },
            {
              id: "tags",
              title: "Tags",
              required: true,
              kind: "multiSelect",
              options: [
                { value: "a", label: "A" },
                { value: "b", label: "B" },
              ],
              minItems: 1,
              maxItems: 2,
              defaultValue: ["a"],
            },
          ],
        }}
        onRespond={vi.fn(async () => undefined)}
      />,
    );

    expect(screen.getByLabelText("Email")).toHaveValue("dev@example.com");
    expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
    expect(screen.getByLabelText("Email")).toHaveAttribute("minlength", "6");
    expect(screen.getByLabelText("Email")).toHaveAttribute("maxlength", "40");
    expect(screen.getByLabelText("Count")).toHaveValue(3);
    expect(screen.getByLabelText("Count")).toHaveAttribute("min", "1");
    expect(screen.getByLabelText("Count")).toHaveAttribute("max", "5");
    expect(screen.getByLabelText("Count")).toHaveAttribute("step", "any");
    expect(screen.getByRole("checkbox", { name: "A" })).toBeChecked();
  });

  it("keeps incomplete numeric text lossless and converts only valid submissions", async () => {
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error("backend rejected fractional integer"))
      .mockResolvedValueOnce(undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "mcpElicitation",
          serverName: "forms",
          elicitationMode: "form",
          message: "Enter numbers",
          elicitationFields: [
            {
              id: "count",
              title: "Count",
              required: true,
              kind: "integer",
              options: [],
            },
            {
              id: "ratio",
              title: "Ratio",
              required: true,
              kind: "number",
              options: [],
            },
          ],
        }}
        onRespond={respond}
      />,
    );

    fireEvent.change(screen.getByLabelText("Count"), {
      target: { value: "2.5" },
    });
    fireEvent.change(screen.getByLabelText("Ratio"), {
      target: { value: "0.25" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "elicitation",
        action: "accept",
        content: { count: 2.5, ratio: 0.25 },
      }),
    );
    expect(screen.getByLabelText("Count")).toHaveValue(2.5);
    fireEvent.change(screen.getByLabelText("Ratio"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(respond).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Ratio")).toHaveValue(null);

    fireEvent.change(screen.getByLabelText("Count"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByLabelText("Ratio"), {
      target: { value: "0.25" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        type: "elicitation",
        action: "accept",
        content: { count: 2, ratio: 0.25 },
      }),
    );
  });

  it("expires at the authoritative deadline and never submits", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    const respond = vi.fn(async () => undefined);
    render(
      <InteractionCard
        interaction={{
          ...base,
          expiresAtMs: now + 1_000,
          kind: "fileApproval",
          reason: "write report",
        }}
        onRespond={respond}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1_001);
    });

    expect(screen.getByRole("status")).toHaveTextContent("请求已过期");
    expect(
      screen.queryByRole("button", { name: "允许" }),
    ).not.toBeInTheDocument();
    expect(respond).not.toHaveBeenCalled();
  });

  it("removes secret input DOM immediately when the deadline expires", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    render(
      <InteractionCard
        interaction={{
          ...base,
          expiresAtMs: now + 1_000,
          kind: "userInput",
          questions: [
            {
              id: "password",
              header: "Password",
              question: "Enter secret",
              isOther: false,
              isSecret: true,
            },
          ],
        }}
        onRespond={vi.fn(async () => undefined)}
      />,
    );
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "expiry-secret-sentinel" },
    });

    await act(async () => {
      vi.advanceTimersByTime(1_001);
    });

    expect(
      screen.queryByDisplayValue("expiry-secret-sentinel"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("请求已过期");
  });

  it("fails closed for an unsupported OpenAI form without inventing fields", () => {
    render(
      <InteractionCard
        interaction={{
          ...base,
          kind: "mcpElicitation",
          serverName: "custom",
          elicitationMode: "openAiForm",
          elicitationRenderable: false,
          message: "Unsupported form",
          elicitationFields: [],
        }}
        onRespond={vi.fn(async () => undefined)}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("无法安全显示此表单");
    expect(
      screen.queryByRole("button", { name: "提交" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeInTheDocument();
  });
});
