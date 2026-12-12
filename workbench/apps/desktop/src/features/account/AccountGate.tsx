import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";

import type {
  AccountLoginV2Request,
  AccountPasswordResetCompleteRequest,
  AccountPasswordResetStartRequest,
  AccountRegisterStartRequest,
  AccountRegisterVerifyRequest,
  AccountSnapshot,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { accountFailure } from "./account-failure";
import {
  type LoginDraft,
  LoginForm,
  type OtpDraft,
  type PasswordResetCompleteDraft,
  PasswordResetCompleteForm,
  PasswordResetStartForm,
  type RegisterStartDraft,
  RegisterStartForm,
  RegisterVerifyForm,
} from "./AccountForms";
import { ParticlesBackground } from "./LoginBackground";
import {
  forgetRecentLoginEmail,
  readRecentLoginEmails,
  rememberRecentLoginEmail,
} from "./recent-login-preference";
import "./account.css";

export const ACCOUNT_UPGRADE_COPY = "账号系统已升级，请验证邮箱并设置新密码。设置完成后，请使用新密码重新登录。";

type AuthScreen =
  | { kind: "login" }
  | { kind: "register"; step: "details" | "otp"; email?: string }
  | { kind: "reset"; step: "email" | "complete"; email?: string };

export interface AccountGateProps {
  access: AccountSnapshot["access"];
  onLogout: () => Promise<void>;
  onLoginV2: (request: AccountLoginV2Request) => Promise<void>;
  onPasswordResetComplete: (request: AccountPasswordResetCompleteRequest) => Promise<void>;
  onPasswordResetStart: (request: AccountPasswordResetStartRequest) => Promise<void>;
  onRegisterStart: (request: AccountRegisterStartRequest) => Promise<void>;
  onRegisterVerify: (request: AccountRegisterVerifyRequest) => Promise<void>;
}

/** Track the app theme so the starfield tint matches catalyst / catalyst-dark. */
function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(
    () => document.documentElement.dataset.theme?.includes("dark") ?? false,
  );
  useEffect(() => {
    const el = document.documentElement;
    const update = () => setDark(el.dataset.theme?.includes("dark") ?? false);
    update();
    const observer = new MutationObserver(update);
    observer.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

export function AccountGate({
  access,
  onLoginV2,
  onLogout,
  onPasswordResetComplete,
  onPasswordResetStart,
  onRegisterStart,
  onRegisterVerify,
}: AccountGateProps) {
  const [screen, setScreen] = useState<AuthScreen>(() => (
    access === "inviteRequired"
      ? { kind: "reset", step: "email" }
      : { kind: "login" }
  ));
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [resendDeadlines, setResendDeadlines] = useState<Record<string, number>>({});
  const [now, setNow] = useState(Date.now);
  const [recentEmails, setRecentEmails] = useState(readRecentLoginEmails);
  const [loginDraft, setLoginDraft] = useState<LoginDraft>({
    email: recentEmails[0] ?? "",
    password: "",
  });
  const [registerDraft, setRegisterDraft] = useState<RegisterStartDraft>({
    name: "",
    email: "",
    password: "",
  });
  const [registerOtp, setRegisterOtp] = useState<OtpDraft>({ otp: "" });
  const [resetEmail, setResetEmail] = useState("");
  const [resetDraft, setResetDraft] = useState<PasswordResetCompleteDraft>({
    otp: "",
    password: "",
  });
  const dark = useIsDarkTheme();
  const coolingDown = Object.values(resendDeadlines).some((deadline) => deadline > now);
  const cooldownKey = (kind: "register" | "reset", email: string) => `${kind}:${email.trim().toLowerCase()}`;
  const cooldown = (kind: "register" | "reset", email: string) => Math.max(
    0, Math.ceil(((resendDeadlines[cooldownKey(kind, email)] ?? 0) - Math.max(now, Date.now())) / 1_000),
  );
  const registrationCooldown = cooldown("register", registerDraft.email);
  const resetCooldown = cooldown("reset", resetEmail);

  useEffect(() => {
    if (!coolingDown) return;
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [coolingDown]);

  useEffect(() => {
    if (access === "inviteRequired") {
      setScreen({ kind: "reset", step: "email" });
    }
  }, [access]);

  const run = async (operation: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    setSuccess(null);
    try {
      await operation();
      return true;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const sendCode = async (kind: "register" | "reset", email: string, operation: () => Promise<void>) => {
    if (cooldown(kind, email) > 0 || !await run(operation)) return false;
    const sentAt = Date.now();
    setNow(sentAt);
    setResendDeadlines((current) => ({
      ...Object.fromEntries(Object.entries(current).filter(([, deadline]) => deadline > sentAt)),
      [cooldownKey(kind, email)]: sentAt + 60_000,
    }));
    return true;
  };

  const onError = (error: unknown) => {
    setFailure(accountFailure(error));
  };

  const onLoginError = (error: unknown) => {
    const nextFailure = accountFailure(error);
    if (nextFailure.code !== "activation_incomplete") {
      setFailure(nextFailure);
      return;
    }
    const email = loginDraft.email;
    setLoginDraft((draft) => ({ ...draft, password: "" }));
    setResetEmail(email);
    setResetDraft({ otp: "", password: "" });
    setFailure(null);
    setSuccess("此邮箱尚未验证，请获取验证码并设置新密码。");
    setScreen({ kind: "reset", step: "email", email });
  };

  const onPasswordResetCompleteError = (error: unknown) => {
    const nextFailure = accountFailure(error);
    setFailure(nextFailure);
    if (nextFailure.code === "activation_incomplete") {
      const email = screen.kind === "reset" ? screen.email ?? resetEmail : resetEmail;
      setResetEmail(email);
      setResetDraft({ otp: "", password: "" });
      setScreen({ kind: "reset", step: "email", email });
    }
  };

  const selectScreen = (kind: AuthScreen["kind"]) => {
    if (busyRef.current) return;
    setFailure(null);
    setSuccess(null);
    if (kind !== "login") {
      setLoginDraft((draft) => ({ ...draft, password: "" }));
    }
    if (kind !== "register") {
      setRegisterDraft((draft) => ({ ...draft, password: "" }));
      setRegisterOtp({ otp: "" });
    }
    if (kind !== "reset") {
      setResetDraft({ otp: "", password: "" });
    }
    if (kind === "login") setScreen({ kind: "login" });
    if (kind === "register") setScreen({ kind: "register", step: "details" });
    if (kind === "reset") setScreen({ kind: "reset", step: "email" });
  };

  const revoked = access === "revoked";
  const switching = access === "switching";
  const expired = access === "expired";

  // Cursor-tracking spotlight: expose pointer position to the card as CSS vars.
  const onMove = useCallback((event: MouseEvent<HTMLElement>) => {
    const el = event.currentTarget;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--account-spot-x", `${event.clientX - rect.left}px`);
    el.style.setProperty("--account-spot-y", `${event.clientY - rect.top}px`);
  }, []);

  return (
    <main className="account-gate">
      <ParticlesBackground dark={dark} />
      <section
        aria-labelledby="account-title"
        className="account-panel"
        onMouseMove={onMove}
      >
        <span className="account-status">
          <i aria-hidden="true" />
          服务在线
        </span>
        <div className="account-brand" aria-hidden="true">C</div>
        <p className="eyebrow">CATALYST WORKBENCH</p>
        <h1 id="account-title">
          {revoked
            ? "账户访问已被撤销"
            : switching
              ? "正在切换账户"
              : screen.kind === "reset"
                ? "验证邮箱并设置新密码"
                : expired
                  ? "会话已过期"
                  : "连接 Cata"}
        </h1>
        <p className="account-copy">
          {revoked
            ? "本地数据仍保留在此设备，但重新获得授权前不会展示账户私有内容。"
            : switching
              ? "正在验证新的 Product Account 与本地数据 owner，请稍候。"
              : screen.kind === "reset"
                ? ACCOUNT_UPGRADE_COPY
                : expired
                  ? "请重新登录。历史内容不会因会话过期而删除或转移给其他账户。"
                  : "使用邮箱登录；旧账号请通过邮箱验证设置新密码。"}
        </p>
        {failure ? (
          <section className="account-failure" data-error-code={failure.code} role="alert">
            <strong>账户操作失败</strong>
            <p>{failure.message}</p>
            {failure.action ? <p>{failure.action}</p> : null}
            <button onClick={() => setFailure(null)} type="button">关闭错误信息</button>
          </section>
        ) : null}
        {success ? <p className="account-success" role="status">{success}</p> : null}
        {revoked ? (
          <>
            <ErrorNotice
              compact
              context="账户不可用"
              failure={{
                status: null,
                code: "account_revoked",
                message: "此账户或设备已被撤销。",
                action: "请联系 Cata 管理员。",
                retryable: false,
                diagnostic: null,
              }}
            />
            <button
              className="primary-button"
              disabled={busy}
              onClick={() => void run(onLogout).catch(onError)}
              type="button"
            >
              {busy ? "正在退出…" : "退出当前账号，使用其他账号登录"}
            </button>
          </>
        ) : switching ? (
          <p className="account-legal" role="status">正在建立新的账号数据边界…</p>
        ) : (
          <CatalystTabs.Root
            onValueChange={selectScreen}
            value={screen.kind}
          >
            <CatalystTabs.List className="account-tabs" aria-label="账户操作">
              <CatalystTabs.Tab className={screen.kind === "login" ? "active" : ""} value="login">
                登录
              </CatalystTabs.Tab>
              <CatalystTabs.Tab className={screen.kind === "register" ? "active" : ""} value="register">
                注册
              </CatalystTabs.Tab>
              <CatalystTabs.Tab className={screen.kind === "reset" ? "active" : ""} value="reset">
                账号系统升级/忘记密码
              </CatalystTabs.Tab>
            </CatalystTabs.List>
            <CatalystTabs.Panel value="login">
              <LoginForm
                busy={busy}
                draft={loginDraft}
                onDraftChange={setLoginDraft}
                onError={onLoginError}
                onForgetRecentEmail={(email) => setRecentEmails(forgetRecentLoginEmail(email))}
                onSelectRecentEmail={(email) => setLoginDraft({ email, password: "" })}
                onSubmit={async (request) => {
                  if (!await run(() => onLoginV2(request))) return;
                  rememberRecentLoginEmail(request.email);
                }}
                recentEmails={recentEmails}
              />
            </CatalystTabs.Panel>
            <CatalystTabs.Panel value="register">
              {screen.kind === "register" && screen.step === "otp" ? (
                <RegisterVerifyForm
                  busy={busy}
                  cooldownSeconds={registrationCooldown}
                  draft={registerOtp}
                  email={screen.email ?? registerDraft.email}
                  onEditEmail={() => {
                    setFailure(null);
                    setRegisterOtp({ otp: "" });
                    setScreen({ kind: "register", step: "details" });
                  }}
                  onDraftChange={setRegisterOtp}
                  onError={onError}
                  onResend={async () => {
                    await sendCode("register", registerDraft.email, () => onRegisterStart(registerDraft));
                  }}
                  onSubmit={async (request) => {
                    if (!await run(() => onRegisterVerify(request))) return;
                    setLoginDraft({ email: request.email, password: "" });
                    setRegisterDraft({ name: "", email: "", password: "" });
                    setRegisterOtp({ otp: "" });
                    setScreen({ kind: "login" });
                    setSuccess("邮箱验证成功，请使用密码登录。");
                  }}
                />
              ) : (
                <RegisterStartForm
                  busy={busy}
                  cooldownSeconds={registrationCooldown}
                  draft={registerDraft}
                  onDraftChange={setRegisterDraft}
                  onError={onError}
                  onSubmit={async (request) => {
                    if (!await sendCode("register", request.email, () => onRegisterStart(request))) return;
                    setRegisterDraft(request);
                    setRegisterOtp({ otp: "" });
                    setScreen({ kind: "register", step: "otp", email: request.email });
                  }}
                />
              )}
            </CatalystTabs.Panel>
            <CatalystTabs.Panel value="reset">
              {screen.kind === "reset" && screen.step === "complete" ? (
                <PasswordResetCompleteForm
                  busy={busy}
                  cooldownSeconds={resetCooldown}
                  draft={resetDraft}
                  email={screen.email ?? resetEmail}
                  onEditEmail={() => {
                    setFailure(null);
                    setResetDraft({ otp: "", password: "" });
                    setScreen({ kind: "reset", step: "email" });
                  }}
                  onDraftChange={setResetDraft}
                  onError={onPasswordResetCompleteError}
                  onResend={async () => {
                    const email = screen.email ?? resetEmail;
                    await sendCode("reset", email, () => onPasswordResetStart({ email }));
                  }}
                  onSubmit={async (request) => {
                    if (!await run(() => onPasswordResetComplete(request))) return;
                    setLoginDraft({ email: request.email, password: "" });
                    setResetDraft({ otp: "", password: "" });
                    setScreen({ kind: "login" });
                    setSuccess("密码已重设，请使用新密码登录。");
                  }}
                />
              ) : (
                <PasswordResetStartForm
                  busy={busy}
                  cooldownSeconds={resetCooldown}
                  email={resetEmail}
                  onEmailChange={setResetEmail}
                  onError={onError}
                  onSubmit={async (request) => {
                    if (!await sendCode("reset", request.email, () => onPasswordResetStart(request))) return;
                    setResetEmail(request.email);
                    setResetDraft({ otp: "", password: "" });
                    setScreen({ kind: "reset", step: "complete", email: request.email });
                  }}
                />
              )}
            </CatalystTabs.Panel>
          </CatalystTabs.Root>
        )}
        <p className="account-legal">继续即表示同意服务条款与隐私政策。</p>
      </section>
    </main>
  );
}
