import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppFailure, FailureSnapshot } from "../../../local-backend/app-failure";
import { localizedCommandFailure } from "../../../presentation/customer-error";
import { ErrorNotice, ErrorNoticeFailureRecorderProvider } from "./ErrorNotice";

const failure: AppFailure = {
  status: 401,
  code: "invalid_credentials",
  message: "邮箱或密码不正确。",
  action: "请检查邮箱和密码后重试。",
  retryable: false,
  diagnostic: {
    source: "runtime",
    rawCode: "INVALID_CREDENTIALS",
    rawMessage: "Credential rejected.",
    rawAction: "Retry with valid credentials.",
  },
};

const safeErrorFixture = JSON.parse(readFileSync(resolve(
  process.cwd(),
  "../../crates/local-api/tests/fixtures/safe-error-contract.json",
), "utf8")) as {
  expectedStableBody: AppFailure;
};

describe("ErrorNotice", () => {
  afterEach(cleanup);

  it("keeps sanitized diagnostics out of the ordinary surface until explicitly opened", () => {
    render(<ErrorNotice failure={failure} context="登录失败" />);

    expect(screen.getByRole("alert")).toHaveTextContent("登录失败");
    expect(screen.getByRole("alert")).toHaveTextContent("邮箱或密码不正确。");
    expect(screen.getByRole("alert")).toHaveTextContent("请检查邮箱和密码后重试。");
    expect(screen.getByText("INVALID_CREDENTIALS")).not.toBeVisible();
    expect(screen.getByLabelText("原始错误信息")).not.toBeVisible();
    expect(screen.getByRole("alert")).not.toHaveTextContent("Credential rejected.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Diagnostic source: runtime");

    fireEvent.click(screen.getByRole("button", { name: "查看技术信息" }));

    expect(screen.getByText("INVALID_CREDENTIALS")).toBeVisible();
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("来源：runtime");
    expect(screen.getByLabelText("原始错误信息")).not.toHaveTextContent("Status: 401");
    expect(screen.getByLabelText("原始错误信息")).not.toHaveTextContent("邮箱或密码不正确。");
  });

  it("copies only approved failure fields", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const failureWithArbitraryPayload = {
      ...failure,
      password: "fake-secret-password=never-copy-this",
    };
    render(<ErrorNotice failure={failureWithArbitraryPayload} context="登录失败" />);

    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("INVALID_CREDENTIALS")));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("问题：登录失败"));
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("fake-secret-password"));
    expect(screen.getByRole("status")).toHaveTextContent("问题详情已复制。");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("keeps unknown backend product fields out of the customer surface and copied summary", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ErrorNotice failure={{
      ...failure,
      code: "future_backend_failure",
      message: "Raw failure at /Users/customer/private.db",
      action: "Inspect https://internal.example.test",
    }} context="操作未完成" />);

    expect(screen.getByRole("alert")).toHaveTextContent("本次操作未完成。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("/Users/customer");
    expect(screen.getByRole("alert")).not.toHaveTextContent("internal.example.test");

    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("/Users/customer"));
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("internal.example.test"));
  });

  it("copies the shared safe-error fixture without nested paths or URLs", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ErrorNotice failure={safeErrorFixture.expectedStableBody} context="服务暂时不可用" />);

    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const copied = writeText.mock.calls[0]?.[0] ?? "";
    expect(copied).toContain("错误代码：auth_server_unavailable");
    expect(copied).toContain("可重试：是");
    expect(copied).not.toMatch(/private\.example|\/Users\/Synthetic|C:\\Users\\Synthetic|file:\/\//u);
  });

  it("omits the raw diagnostic block when no diagnostic is approved", () => {
    render(<ErrorNotice failure={{ ...failure, diagnostic: null }} context="登录失败" />);

    expect(screen.queryByLabelText("原始错误信息")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看技术信息" })).not.toBeInTheDocument();
  });

  it("dismisses the current failure and shows a later failure", () => {
    const onDismiss = vi.fn();
    const view = render(
      <ErrorNotice failure={failure} context="登录失败" onDismiss={onDismiss} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "关闭错误信息" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onDismiss).toHaveBeenCalledOnce();

    view.rerender(
      <ErrorNotice
        failure={{ ...failure, code: "account_required" }}
        context="需要登录"
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("需要登录");
  });

  it("reports a failed copy without exposing the clipboard error", async () => {
    const writeText = vi.fn(async () => { throw new Error("private clipboard stack"); });
    const recordFailure = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <ErrorNoticeFailureRecorderProvider value={recordFailure}>
        <ErrorNotice failure={failure} context="登录失败" />
      </ErrorNoticeFailureRecorderProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("自动复制未成功，请选择上方问题详情手动复制。"));
    expect(screen.getByLabelText("可手动复制的问题详情")).toHaveTextContent("错误代码：invalid_credentials");
    expect(recordFailure).toHaveBeenCalledWith("error-notice.copy", expect.any(Error));
    expect(screen.queryByText("private clipboard stack")).not.toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("exposes selectable safe details when copying fails without an approved diagnostic", async () => {
    const writeText = vi.fn(async () => { throw new Error("private clipboard stack"); });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ErrorNotice failure={{ ...failure, diagnostic: null }} context="登录失败" />);

    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("自动复制未成功，请选择上方问题详情手动复制。"));
    const details = screen.getByLabelText("可手动复制的问题详情");
    expect(details).toBeVisible();
    expect(details).toHaveStyle({ userSelect: "text" });
    expect(details).toHaveTextContent("问题：登录失败");
    expect(details).toHaveTextContent("错误代码：invalid_credentials");
    expect(details).not.toHaveTextContent("private clipboard stack");
    expect(screen.queryByRole("button", { name: "查看技术信息" })).not.toBeInTheDocument();
  });

  it("clears copy feedback for a later failure and ignores a previous copy completing late", async () => {
    let rejectPrevious: (error: Error) => void = () => undefined;
    const previousCopy = new Promise<void>((_resolve, reject) => { rejectPrevious = reject; });
    const writeText = vi.fn()
      .mockImplementationOnce(() => previousCopy)
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const nextFailure = { ...failure, code: "account_required" };
    const view = render(<ErrorNotice failure={failure} context="登录失败" />);
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    view.rerender(<ErrorNotice failure={nextFailure} context="需要登录" />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("问题详情已复制。"));

    await act(async () => { rejectPrevious(new Error("old clipboard failure")); });
    expect(screen.getByRole("status")).toHaveTextContent("问题详情已复制。");
    expect(screen.queryByLabelText("可手动复制的问题详情")).not.toBeInTheDocument();

    view.rerender(<ErrorNotice failure={{ ...nextFailure }} context="需要登录" />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("hides the previous manual-copy details when the failure changes", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard unavailable"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const view = render(<ErrorNotice failure={failure} context="登录失败" />);
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(screen.getByLabelText("可手动复制的问题详情")).toBeVisible());

    view.rerender(<ErrorNotice failure={{ ...failure, code: "account_required" }} context="需要登录" />);
    expect(screen.queryByLabelText("可手动复制的问题详情")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("keeps explicitly approved contextual command copy", () => {
    render(<ErrorNotice
      failure={localizedCommandFailure({
        ...failure,
        code: "model_unavailable",
        message: "PPT Pro 使用的模型当前不可用，请稍后重试。",
        action: null,
      })}
    />);

    expect(screen.getByRole("alert")).toHaveTextContent("PPT Pro 使用的模型当前不可用");
    expect(screen.getByRole("alert")).not.toHaveTextContent("请先在设置中配置可用模型");
  });

  it("labels persisted failures as history in the notice and copied details", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    const historical: FailureSnapshot = { ...failure, code: "legacy-feed-error", occurredAtMs: 42 };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ErrorNotice failure={historical} />);

    expect(screen.getByText(/历史记录/u)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("记录类型：历史错误"));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("历史错误代码：legacy-feed-error"));
  });

  it("gives each notice an independent polite copy status outside its alert", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("private clipboard stack"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <>
        <ErrorNotice failure={failure} context="登录失败" />
        <ErrorNotice failure={{ ...failure, code: "account_required" }} context="需要登录" />
      </>,
    );

    const statuses = screen.getAllByRole("status");
    const buttons = screen.getAllByRole("button", { name: "复制问题详情" });
    const ids = statuses.map((status) => status.id);
    expect(new Set(ids).size).toBe(2);
    buttons.forEach((button, index) => {
      expect(button).toHaveAttribute("aria-describedby", ids[index]);
      expect(statuses[index].closest('[role="alert"]')).toBeNull();
    });

    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);

    await waitFor(() => expect(statuses[0]).toHaveTextContent("问题详情已复制。"));
    await waitFor(() => expect(statuses[1]).toHaveTextContent("自动复制未成功，请选择上方问题详情手动复制。"));
    expect(screen.queryByText("private clipboard stack")).not.toBeInTheDocument();
  });

  it("wraps a long diagnostic code inside a narrow notice", () => {
    const css = readFileSync("src/ui/patterns/error-notice/error-notice.css", "utf8");

    expect(css).toMatch(/\.error-notice__code\s*\{[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.error-notice__code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(css).toMatch(/\.error-notice__diagnostic\s*\{[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.error-notice__diagnostic\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(css).toMatch(/\.error-notice__diagnostic\s*\{[^}]*white-space:\s*pre-wrap/s);
  });
});
