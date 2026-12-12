import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AccountGate } from "./AccountGate";

vi.mock("./LoginBackground", () => ({ ParticlesBackground: () => null }));
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

function setup(access: "signedOut" | "revoked" = "signedOut") {
  const callbacks = {
    onLoginV2: vi.fn(async () => undefined),
    onLogout: vi.fn(async () => undefined),
    onPasswordResetComplete: vi.fn(async () => undefined),
    onPasswordResetStart: vi.fn(async () => undefined),
    onRegisterStart: vi.fn(async () => undefined),
    onRegisterVerify: vi.fn(async () => undefined),
  };
  render(<AccountGate access={access} {...callbacks} />);
  return callbacks;
}

async function startReset() {
  fireEvent.click(screen.getByRole("tab", { name: "账号系统升级/忘记密码" }));
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "audit@example.com" } });
  fireEvent.submit(screen.getByLabelText("邮箱").closest("form")!);
  await act(async () => Promise.resolve());
}

it("explains password requirements when registration cannot continue", () => {
  setup();
  fireEvent.click(screen.getByRole("tab", { name: "注册" }));
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "Audit User" } });
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "audit@example.com" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "1234567" } });
  expect(screen.getByRole("button", { name: "发送验证码" })).toBeDisabled();
  expect(screen.getByLabelText("密码")).toHaveAccessibleDescription(/8.*128/);
});

it("allows editing a mistaken email without losing the resend deadline", async () => {
  const callbacks = setup();
  await startReset();
  fireEvent.click(screen.getByRole("button", { name: "修改邮箱" }));
  expect(screen.getByLabelText("邮箱")).toHaveValue("audit@example.com");
  expect(screen.getByRole("button", { name: /发送.*60/ })).toBeDisabled();
  fireEvent.submit(screen.getByLabelText("邮箱").closest("form")!);
  await act(async () => Promise.resolve());
  expect(callbacks.onPasswordResetStart).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "correct@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
  await act(async () => Promise.resolve());
  expect(callbacks.onPasswordResetStart).toHaveBeenLastCalledWith({ email: "correct@example.com" });
});

it("retains per-email cooldown across tabs and uses elapsed wall time", async () => {
  vi.useFakeTimers();
  const callbacks = setup();
  await startReset();
  fireEvent.click(screen.getByRole("tab", { name: "登录" }));
  fireEvent.click(screen.getByRole("tab", { name: "账号系统升级/忘记密码" }));
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "AUDIT@example.com" } });
  fireEvent.submit(screen.getByLabelText("邮箱").closest("form")!);
  await act(async () => Promise.resolve());
  expect(callbacks.onPasswordResetStart).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 61_000);
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
  await act(async () => Promise.resolve());
  expect(callbacks.onPasswordResetStart).toHaveBeenCalledTimes(2);
});

it("explains new password requirements and clears secrets when editing the reset email", async () => {
  setup();
  await startReset();
  expect(screen.getByLabelText("新密码")).toHaveAccessibleDescription(/8.*128/);
  fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
  fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "new-password" } });
  fireEvent.click(screen.getByRole("button", { name: "修改邮箱" }));
  expect(screen.queryByLabelText("验证码")).toBeNull();
  expect(screen.queryByLabelText("新密码")).toBeNull();
});

it("offers a trusted logout from revoked without opening account data", async () => {
  const callbacks = setup("revoked");
  expect(screen.queryByLabelText("邮箱")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "退出当前账号，使用其他账号登录" }));
  await act(async () => Promise.resolve());
  expect(callbacks.onLogout).toHaveBeenCalledTimes(1);
  expect(callbacks.onLoginV2).not.toHaveBeenCalled();
});

it("lets registration correct its email and keeps registration and reset cooldowns separate", async () => {
  const callbacks = setup();
  await startReset();
  fireEvent.click(screen.getByRole("tab", { name: "注册" }));
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "Audit User" } });
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "audit@example.com" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "safe-password" } });
  fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
  await act(async () => Promise.resolve());
  expect(callbacks.onRegisterStart).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "修改邮箱" }));
  expect(screen.getByLabelText("姓名")).toHaveValue("Audit User");
  expect(screen.getByLabelText("邮箱")).toHaveValue("audit@example.com");
  expect(screen.getByRole("button", { name: /发送.*60/ })).toBeDisabled();
});
