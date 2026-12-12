import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-client";
import { AccountGate } from "./AccountGate";
import { rememberRecentLoginEmail } from "./recent-login-preference";

const recordFailure = vi.hoisted(() => vi.fn());

vi.mock("../../platform/error-diagnostics", () => ({
  recordFailure,
  recordUnexpectedFailure: () => undefined,
}));
vi.mock("./LoginBackground", () => ({ ParticlesBackground: () => null }));

const UPGRADE_COPY = "账号系统已升级，请验证邮箱并设置新密码。设置完成后，请使用新密码重新登录。";

function handlers() {
  return {
    onLogout: vi.fn(async () => undefined),
    onLoginV2: vi.fn(async (): Promise<void> => undefined),
    onPasswordResetComplete: vi.fn(async (): Promise<void> => undefined),
    onPasswordResetStart: vi.fn(async (): Promise<void> => undefined),
    onRegisterStart: vi.fn(async (): Promise<void> => undefined),
    onRegisterVerify: vi.fn(async (): Promise<void> => undefined),
  };
}

function renderGate(overrides: Partial<ReturnType<typeof handlers>> = {}) {
  const callbacks = { ...handlers(), ...overrides };
  const view = render(
    <AccountGate access="signedOut" {...callbacks} />,
  );
  return { ...callbacks, ...view };
}

function authError(code: string): LocalApiError {
  return new LocalApiError(400, {
    code,
    message: "REMOTE_MESSAGE_CONTAINING_secret-password",
    action: "REMOTE_ACTION_CONTAINING_123456",
    diagnostic: {
      source: "runtime",
      rawCode: "REMOTE_RAW_CODE",
      rawMessage: "REMOTE_RAW_secret-password_123456",
      rawAction: "REMOTE_RAW_ACTION",
    },
  });
}

async function startRegistration(
  callbacks: ReturnType<typeof handlers>,
  email = "new@example.com",
): Promise<void> {
  fireEvent.click(screen.getByRole("tab", { name: "注册" }));
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "New User" } });
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret-password" } });
  fireEvent.submit(screen.getByLabelText("密码").closest("form")!);
  await act(async () => Promise.resolve());
  expect(callbacks.onRegisterStart).toHaveBeenCalledWith({
    email,
    name: "New User",
    password: "secret-password",
  });
}

async function startReset(
  callbacks: ReturnType<typeof handlers>,
  email = "legacy@example.com",
): Promise<void> {
  fireEvent.click(screen.getByRole("tab", { name: "账号系统升级/忘记密码" }));
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: email } });
  fireEvent.submit(screen.getByLabelText("邮箱").closest("form")!);
  await act(async () => Promise.resolve());
  expect(callbacks.onPasswordResetStart).toHaveBeenCalledWith({ email });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  recordFailure.mockClear();
  vi.useRealTimers();
});

describe("Better Auth email OTP flow", () => {
  it("offers only login, registration, and account upgrade/password reset", () => {
    renderGate();

    expect(screen.getByRole("tab", { name: "登录" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "注册" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "账号系统升级/忘记密码" })).toBeInTheDocument();
    expect(screen.queryByText("邀请码")).not.toBeInTheDocument();
  });

  it("registers without an invite, verifies a six-digit OTP, then returns to login with secrets cleared", async () => {
    const callbacks = handlers();
    renderGate(callbacks);

    await startRegistration(callbacks);
    expect(screen.queryByLabelText("邀请码")).not.toBeInTheDocument();
    expect(screen.getByText("验证码已发送至 new@example.com")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "12a34567" } });
    expect(screen.getByLabelText("验证码")).toHaveValue("123456");
    fireEvent.submit(screen.getByLabelText("验证码").closest("form")!);

    await waitFor(() => expect(callbacks.onRegisterVerify).toHaveBeenCalledWith({
      email: "new@example.com",
      otp: "123456",
    }));
    expect(callbacks.onLoginV2).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("邮箱验证成功，请使用密码登录。"));
    expect(screen.getByRole("tab", { name: "登录" })).toHaveClass("active");
    expect(screen.getByLabelText("邮箱")).toHaveValue("new@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("");
    expect(screen.queryByLabelText("验证码")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("secret-password");
  });

  it("locks OTP resend for sixty seconds and reuses the non-secret registration details", async () => {
    vi.useFakeTimers();
    const callbacks = handlers();
    renderGate(callbacks);

    await startRegistration(callbacks);
    const locked = screen.getByRole("button", { name: "重新发送（60秒）" });
    expect(locked).toBeDisabled();

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    const resend = screen.getByRole("button", { name: "重新发送验证码" });
    expect(resend).toBeEnabled();
    fireEvent.click(resend);

    await act(async () => Promise.resolve());
    expect(callbacks.onRegisterStart).toHaveBeenCalledTimes(2);
    expect(callbacks.onRegisterStart).toHaveBeenLastCalledWith({
      email: "new@example.com",
      name: "New User",
      password: "secret-password",
    });
  });

  it("freezes a pending registration request so editing cannot redirect OTP resend", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const onRegisterStart = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderGate({ onRegisterStart });

    fireEvent.click(screen.getByRole("tab", { name: "注册" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "Original User" } });
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "original@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "original-secret" } });
    fireEvent.submit(screen.getByLabelText("密码").closest("form")!);
    await act(async () => Promise.resolve());

    expect(onRegisterStart).toHaveBeenCalledWith({
      name: "Original User",
      email: "original@example.com",
      password: "original-secret",
    });
    expect(screen.getByLabelText("姓名")).toBeDisabled();
    expect(screen.getByLabelText("邮箱")).toBeDisabled();
    expect(screen.getByLabelText("密码")).toBeDisabled();
    expect(screen.getByLabelText("密码").closest("form")).toHaveAttribute("aria-busy", "true");

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "Changed User" } });
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "changed@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "changed-secret" } });
    await act(async () => finish());

    const otp = screen.getByLabelText("验证码");
    expect(screen.getByRole("status")).toHaveTextContent("验证码已发送至 original@example.com");
    expect(otp).toHaveFocus();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    fireEvent.click(screen.getByRole("button", { name: "重新发送验证码" }));

    expect(onRegisterStart).toHaveBeenLastCalledWith({
      name: "Original User",
      email: "original@example.com",
      password: "original-secret",
    });
  });

  it("shows the fixed migration copy and resets a password without creating a session", async () => {
    const callbacks = handlers();
    renderGate(callbacks);

    await startReset(callbacks);
    expect(screen.getByText(UPGRADE_COPY)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "65432" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "replacement-secret" } });
    expect(screen.getByRole("button", { name: "重设密码" })).toBeDisabled();
    expect(callbacks.onPasswordResetComplete).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "654321" } });
    fireEvent.submit(screen.getByLabelText("新密码").closest("form")!);

    await waitFor(() => expect(callbacks.onPasswordResetComplete).toHaveBeenCalledWith({
      email: "legacy@example.com",
      otp: "654321",
      password: "replacement-secret",
    }));
    expect(callbacks.onLoginV2).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("密码已重设，请使用新密码登录。"));
    expect(screen.getByRole("tab", { name: "登录" })).toHaveClass("active");
    expect(screen.getByLabelText("邮箱")).toHaveValue("legacy@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("");
    expect(screen.queryByLabelText("验证码")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("replacement-secret");
  });

  it.each([
    [7, false],
    [8, true],
    [128, true],
    [129, false],
  ])("enforces the 8-128 character registration password contract at %i characters", async (length, accepted) => {
    const user = userEvent.setup();
    const callbacks = handlers();
    renderGate(callbacks);
    fireEvent.click(screen.getByRole("tab", { name: "注册" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "Boundary User" } });
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "boundary@example.com" } });
    const password = screen.getByLabelText("密码");
    fireEvent.change(password, { target: { value: "p".repeat(length) } });

    expect(password).toHaveAttribute("minlength", "8");
    expect(password).toHaveAttribute("maxlength", "128");
    const submit = screen.getByRole("button", { name: "发送验证码" });
    if (accepted) expect(submit).toBeEnabled();
    else expect(submit).toBeDisabled();
    password.focus();
    await user.keyboard("{Enter}");
    if (!accepted) fireEvent.submit(password.closest("form")!);

    await waitFor(() => expect(callbacks.onRegisterStart).toHaveBeenCalledTimes(accepted ? 1 : 0));
  });

  it.each([
    [7, false],
    [8, true],
    [128, true],
    [129, false],
  ])("enforces the 8-128 character reset password contract at %i characters", async (length, accepted) => {
    const user = userEvent.setup();
    const callbacks = handlers();
    renderGate(callbacks);
    await startReset(callbacks);
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    const password = screen.getByLabelText("新密码");
    fireEvent.change(password, { target: { value: "p".repeat(length) } });

    expect(password).toHaveAttribute("minlength", "8");
    expect(password).toHaveAttribute("maxlength", "128");
    const submit = screen.getByRole("button", { name: "重设密码" });
    if (accepted) expect(submit).toBeEnabled();
    else expect(submit).toBeDisabled();
    password.focus();
    await user.keyboard("{Enter}");
    if (!accepted) fireEvent.submit(password.closest("form")!);

    await waitFor(() => expect(callbacks.onPasswordResetComplete)
      .toHaveBeenCalledTimes(accepted ? 1 : 0));
  });

  it("uses native Enter submission for login", async () => {
    const user = userEvent.setup();
    const callbacks = handlers();
    renderGate(callbacks);
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "user@example.com" } });
    const password = screen.getByLabelText("密码");
    fireEvent.change(password, { target: { value: "secret-password" } });

    password.focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(callbacks.onLoginV2).toHaveBeenCalledOnce());
  });

  it("uses native Enter submission for registration OTP verification", async () => {
    const user = userEvent.setup();
    const callbacks = handlers();
    renderGate(callbacks);
    await startRegistration(callbacks);
    const otp = screen.getByLabelText("验证码");
    fireEvent.change(otp, { target: { value: "123456" } });

    otp.focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(callbacks.onRegisterVerify).toHaveBeenCalledWith({
      email: "new@example.com",
      otp: "123456",
    }));
  });

  it("submits valid login through loginV2 once and clears its password", async () => {
    let finish!: () => void;
    const onLoginV2 = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    rememberRecentLoginEmail("recent@example.com");
    renderGate({ onLoginV2 });
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "user@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret-password" } });
    const form = screen.getByLabelText("密码").closest("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(onLoginV2).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "正在登录…" })).toBeDisabled();
    expect(screen.getByLabelText("邮箱")).toBeDisabled();
    expect(screen.getByLabelText("密码")).toBeDisabled();
    expect(screen.getByRole("button", { name: "recent@example.com" })).toBeDisabled();
    expect(form).toHaveAttribute("aria-busy", "true");

    await act(async () => finish());
    expect(screen.getByLabelText("密码")).toHaveValue("");
  });

  it("clears the login password when leaving and returning to the login tab", () => {
    renderGate();
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "do-not-retain" } });

    fireEvent.click(screen.getByRole("tab", { name: "注册" }));
    fireEvent.click(screen.getByRole("tab", { name: "登录" }));

    expect(screen.getByLabelText("密码")).toHaveValue("");
  });

  it("keeps the OTP step after an invalid or expired verification code", async () => {
    const callbacks = handlers();
    callbacks.onRegisterVerify.mockRejectedValueOnce(authError("invalid_or_expired_code"));
    renderGate(callbacks);
    await startRegistration(callbacks);
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    fireEvent.submit(screen.getByLabelText("验证码").closest("form")!);

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveTextContent("验证码无效或已过期。"));
    expect(screen.getByLabelText("验证码")).toHaveValue("123456");
    expect(document.body).not.toHaveTextContent("REMOTE_");
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["account_rate_limited", "操作过于频繁，请稍后再试。"],
    ["auth_server_unavailable", "Cata 身份验证服务暂时不可用。"],
  ])("localizes %s without rendering or logging remote details", async (code, copy) => {
    const onPasswordResetStart = vi.fn(async () => { throw authError(code); });
    renderGate({ onPasswordResetStart });
    fireEvent.click(screen.getByRole("tab", { name: "账号系统升级/忘记密码" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "legacy@example.com" } });
    fireEvent.submit(screen.getByLabelText("邮箱").closest("form")!);

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(copy));
    expect(document.body).not.toHaveTextContent("REMOTE_");
    expect(document.body).not.toHaveTextContent("secret-password");
    expect(document.body).not.toHaveTextContent("123456");
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("keeps the reset identity and clears secrets when activation remains incomplete", async () => {
    const callbacks = handlers();
    callbacks.onPasswordResetComplete.mockRejectedValueOnce(authError("activation_incomplete"));
    renderGate(callbacks);
    await startReset(callbacks);
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "replacement-secret" } });
    fireEvent.submit(screen.getByLabelText("新密码").closest("form")!);

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveTextContent("账户激活尚未完成。"));
    expect(screen.getByLabelText("邮箱")).toHaveValue("legacy@example.com");
    expect(screen.getByRole("alert")).toHaveTextContent("重新获取验证码");
    expect(screen.getByRole("alert")).toHaveTextContent("联系支持");
    expect(screen.queryByLabelText("验证码")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("新密码")).not.toBeInTheDocument();
    expect(screen.queryByText("REMOTE_RAW_CODE")).not.toBeInTheDocument();
    expect(screen.queryByText("replacement-secret")).not.toBeInTheDocument();
  });

  it("does not retain password or OTP fields after unmount", async () => {
    const callbacks = handlers();
    const first = renderGate(callbacks);
    await startRegistration(callbacks);
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    first.unmount();

    renderGate();
    fireEvent.click(screen.getByRole("tab", { name: "注册" }));
    expect(screen.getByLabelText("密码")).toHaveValue("");
    expect(localStorage.getItem("catalyst.account.recent-logins.v1") ?? "")
      .not.toMatch(/secret-password|123456/u);
  });
});
