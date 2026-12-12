import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-client";
import { AccountGate, type AccountGateProps } from "./AccountGate";
import { readRecentLoginEmails, rememberRecentLoginEmail } from "./recent-login-preference";

vi.mock("./LoginBackground", () => ({ ParticlesBackground: () => null }));

function props(overrides: Partial<AccountGateProps> = {}): AccountGateProps {
  return {
    access: "signedOut",
    onLogout: vi.fn(async () => undefined),
    onLoginV2: vi.fn(async () => undefined),
    onPasswordResetComplete: vi.fn(async () => undefined),
    onPasswordResetStart: vi.fn(async () => undefined),
    onRegisterStart: vi.fn(async () => undefined),
    onRegisterVerify: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function signIn(): Promise<void> {
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "user@example.com" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret-password" } });
  fireEvent.submit(screen.getByLabelText("密码").closest("form")!);
}

function accountError(code: string, status = 401): LocalApiError {
  return new LocalApiError(status, {
    code,
    message: "REMOTE_SECRET_MESSAGE",
    action: "REMOTE_SECRET_ACTION",
    diagnostic: {
      source: "runtime",
      rawCode: "REMOTE_CODE",
      rawMessage: "REMOTE_SECRET_MESSAGE",
      rawAction: "REMOTE_SECRET_ACTION",
    },
  });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("AccountGate", () => {
  it("prefills and manages recent login emails without storing passwords", () => {
    rememberRecentLoginEmail("older@example.com");
    rememberRecentLoginEmail("recent@example.com");
    render(<AccountGate {...props()} />);

    expect(screen.getByLabelText("邮箱")).toHaveValue("recent@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "not-stored" } });
    fireEvent.click(screen.getByRole("button", { name: "older@example.com" }));
    expect(screen.getByLabelText("邮箱")).toHaveValue("older@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "忘记账号 older@example.com" }));
    expect(readRecentLoginEmails()).toEqual(["recent@example.com"]);
    expect(localStorage.getItem("catalyst.account.recent-logins.v1")).not.toContain("not-stored");
  });

  it("records an email only after the complete loginV2 boundary succeeds", async () => {
    let resolveLogin!: () => void;
    const onLoginV2 = vi.fn(() => new Promise<void>((resolve) => { resolveLogin = resolve; }));
    render(<AccountGate {...props({ onLoginV2 })} />);
    await signIn();
    expect(readRecentLoginEmails()).toEqual([]);

    resolveLogin();
    await waitFor(() => expect(readRecentLoginEmails()).toEqual(["user@example.com"]));
  });

  it("localizes invalid credentials and never renders remote diagnostics", async () => {
    const onLoginV2 = vi.fn(async () => { throw accountError("invalid_credentials"); });
    render(<AccountGate {...props({ onLoginV2 })} />);

    await signIn();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("邮箱或密码不正确。"));
    expect(screen.getByRole("alert")).toHaveTextContent("请检查邮箱和密码后重试。");
    expect(document.body).not.toHaveTextContent("REMOTE_");
    expect(screen.getByLabelText("邮箱")).toHaveValue("user@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("secret-password");
  });

  it("explains account authority changes instead of showing a generic request failure", async () => {
    const onLoginV2 = vi.fn(async () => { throw accountError("account_changed", 409); });
    render(<AccountGate {...props({ onLoginV2 })} />);

    await signIn();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("账户状态刚刚发生变化。"));
    expect(screen.getByRole("alert")).toHaveTextContent("请刷新后重试。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("请求失败，请重试。");
  });

  it("routes an unverified login to password reset with guidance and no retained password", async () => {
    const onLoginV2 = vi.fn(async () => { throw accountError("activation_incomplete"); });
    render(<AccountGate {...props({ onLoginV2 })} />);

    await signIn();

    await waitFor(() => expect(screen.getByRole("heading", { name: "验证邮箱并设置新密码" }))
      .toBeInTheDocument());
    expect(screen.getByRole("status"))
      .toHaveTextContent("此邮箱尚未验证，请获取验证码并设置新密码。");
    expect(screen.getByLabelText("邮箱")).toHaveValue("user@example.com");
    expect(screen.queryByLabelText("密码")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("secret-password");
  });

  it("routes legacy inviteRequired snapshots to email recovery without an invite form", () => {
    render(<AccountGate {...props({ access: "inviteRequired" })} />);

    expect(screen.getByRole("heading", { name: "验证邮箱并设置新密码" })).toBeInTheDocument();
    expect(screen.getByText(/账号系统已升级，请验证邮箱并设置新密码/u)).toBeInTheDocument();
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
    expect(screen.queryByText("邀请码")).not.toBeInTheDocument();
  });

  it("distinguishes an expired session from explicit sign-out without deleting the login path", () => {
    render(<AccountGate {...props({ access: "expired" })} />);

    expect(screen.getByRole("heading", { name: "会话已过期" })).toBeInTheDocument();
    expect(screen.getByText(/历史内容不会因会话过期而删除或转移/u)).toBeInTheDocument();
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
  });

  it("keeps revoked and switching states out of the sign-in form", () => {
    const callbacks = props({ access: "revoked" });
    const { rerender } = render(<AccountGate {...callbacks} />);
    expect(screen.getByRole("heading", { name: "账户访问已被撤销" })).toBeInTheDocument();
    expect(screen.getByText(/本地数据仍保留在此设备/u)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("此账户或设备已被撤销");
    expect(screen.queryByLabelText("邮箱")).not.toBeInTheDocument();

    rerender(<AccountGate {...props({ access: "switching" })} />);
    expect(screen.getByRole("heading", { name: "正在切换账户" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("正在建立新的账号数据边界");
    expect(screen.queryByLabelText("邮箱")).not.toBeInTheDocument();
  });
});
