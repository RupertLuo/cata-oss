import { X } from "lucide-react";
import { type FormEvent } from "react";

import type {
  AccountLoginRequest,
  AccountPasswordResetCompleteRequest,
  AccountRegisterStartRequest,
  AccountRegisterVerifyRequest,
} from "../../local-backend/contracts";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { recordUnexpectedFailure } from "../../platform/error-diagnostics";

interface FormStateProps {
  busy: boolean;
  onError: (error: unknown) => void;
}

const MIN_NEW_PASSWORD_LENGTH = 8;
const MAX_NEW_PASSWORD_LENGTH = 128;

function validNewPassword(password: string): boolean {
  return password.length >= MIN_NEW_PASSWORD_LENGTH
    && password.length <= MAX_NEW_PASSWORD_LENGTH;
}

export interface LoginDraft {
  email: string;
  password: string;
}

export type RegisterStartDraft = AccountRegisterStartRequest;

export interface OtpDraft {
  otp: string;
}

export type PasswordResetCompleteDraft = Omit<
  AccountPasswordResetCompleteRequest,
  "email"
>;

export function LoginForm({
  busy,
  draft,
  onDraftChange,
  onError,
  onForgetRecentEmail,
  onSelectRecentEmail,
  onSubmit,
  recentEmails,
}: FormStateProps & {
  draft: LoginDraft;
  onDraftChange: (draft: LoginDraft) => void;
  onForgetRecentEmail: (email: string) => void;
  onSelectRecentEmail: (email: string) => void;
  onSubmit: (request: AccountLoginRequest) => Promise<void>;
  recentEmails: string[];
}) {
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !draft.email || !draft.password) return;
    try {
      await onSubmit(draft);
      onDraftChange({ ...draft, password: "" });
    } catch (error) {
      recordUnexpectedFailure("account.login", error);
      onError(error);
    }
  };
  return (
    <form aria-busy={busy} className="account-form" onSubmit={submit}>
      {recentEmails.length > 0 ? (
        <section aria-label="最近登录账号" className="recent-login-list">
          <span>最近登录</span>
          <div>
            {recentEmails.map((email) => (
              <span className="recent-login-item" key={email.toLocaleLowerCase()}>
                <button
                  aria-pressed={draft.email.toLocaleLowerCase() === email.toLocaleLowerCase()}
                  className="recent-login-select"
                  disabled={busy}
                  onClick={() => onSelectRecentEmail(email)}
                  type="button"
                >
                  {email}
                </button>
                <button
                  aria-label={`忘记账号 ${email}`}
                  className="recent-login-forget"
                  disabled={busy}
                  onClick={() => onForgetRecentEmail(email)}
                  title="忘记此账号"
                  type="button"
                >
                  <X aria-hidden="true" size={13} />
                </button>
              </span>
            ))}
          </div>
        </section>
      ) : null}
      <Field
        autoComplete="email"
        disabled={busy}
        label="邮箱"
        name="email"
        type="email"
        value={draft.email}
        onChange={(email) => onDraftChange({ ...draft, email })}
      />
      <Field
        autoComplete="current-password"
        disabled={busy}
        label="密码"
        name="password"
        type="password"
        value={draft.password}
        onChange={(password) => onDraftChange({ ...draft, password })}
      />
      <button className="primary-button" disabled={busy || !draft.email || !draft.password} type="submit">
        {busy ? "正在登录…" : "登录"}
      </button>
    </form>
  );
}

export function RegisterStartForm({
  busy,
  cooldownSeconds,
  draft,
  onDraftChange,
  onError,
  onSubmit,
}: FormStateProps & {
  cooldownSeconds: number;
  draft: RegisterStartDraft;
  onDraftChange: (draft: RegisterStartDraft) => void;
  onSubmit: (request: RegisterStartDraft) => Promise<void>;
}) {
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || cooldownSeconds > 0 || !draft.name || !draft.email || !validNewPassword(draft.password)) return;
    try {
      await onSubmit(draft);
    } catch (error) {
      recordUnexpectedFailure("account.register.start", error);
      onError(error);
    }
  };
  return (
    <form aria-busy={busy} className="account-form" onSubmit={submit}>
      <Field
        autoComplete="name"
        disabled={busy}
        label="姓名"
        name="register-name"
        value={draft.name}
        onChange={(name) => onDraftChange({ ...draft, name })}
      />
      <Field
        autoComplete="email"
        disabled={busy}
        label="邮箱"
        name="register-email"
        type="email"
        value={draft.email}
        onChange={(email) => onDraftChange({ ...draft, email })}
      />
      <Field
        autoComplete="new-password"
        disabled={busy}
        label="密码"
        maxLength={MAX_NEW_PASSWORD_LENGTH}
        minLength={MIN_NEW_PASSWORD_LENGTH}
        name="register-password"
        type="password"
        value={draft.password}
        onChange={(password) => onDraftChange({ ...draft, password })}
      />
      <button
        className="primary-button"
        disabled={busy || cooldownSeconds > 0 || !draft.name || !draft.email || !validNewPassword(draft.password)}
        type="submit"
      >
        {busy ? "正在发送验证码…" : cooldownSeconds > 0 ? `发送验证码（${cooldownSeconds}秒）` : "发送验证码"}
      </button>
    </form>
  );
}

export function RegisterVerifyForm({
  busy,
  cooldownSeconds,
  draft,
  email,
  onDraftChange,
  onError,
  onResend,
  onEditEmail,
  onSubmit,
}: FormStateProps & {
  cooldownSeconds: number;
  draft: OtpDraft;
  email: string;
  onDraftChange: (draft: OtpDraft) => void;
  onResend: () => Promise<void>;
  onEditEmail: () => void;
  onSubmit: (request: AccountRegisterVerifyRequest) => Promise<void>;
}) {
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || draft.otp.length !== 6) return;
    try {
      await onSubmit({ email, otp: draft.otp });
    } catch (error) {
      recordUnexpectedFailure("account.register.verify", error);
      onError(error);
    }
  };
  return (
    <form aria-busy={busy} className="account-form" onSubmit={submit}>
      <p className="account-flow-note" role="status">验证码已发送至 {email}</p>
      <OtpField busy={busy} draft={draft} onDraftChange={onDraftChange} />
      <button className="primary-button" disabled={busy || draft.otp.length !== 6} type="submit">
        {busy ? "正在验证…" : "验证邮箱"}
      </button>
      <button
        className="account-return"
        disabled={busy || cooldownSeconds > 0}
        onClick={() => void onResend().catch(onError)}
        type="button"
      >
        {cooldownSeconds > 0 ? `重新发送（${cooldownSeconds}秒）` : "重新发送验证码"}
      </button>
      <button className="account-return" disabled={busy} onClick={onEditEmail} type="button">
        修改邮箱
      </button>
    </form>
  );
}

export function PasswordResetStartForm({
  busy,
  cooldownSeconds,
  email,
  onEmailChange,
  onError,
  onSubmit,
}: FormStateProps & {
  cooldownSeconds: number;
  email: string;
  onEmailChange: (email: string) => void;
  onSubmit: (request: { email: string }) => Promise<void>;
}) {
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || cooldownSeconds > 0 || !email) return;
    try {
      await onSubmit({ email });
    } catch (error) {
      recordUnexpectedFailure("account.password-reset.start", error);
      onError(error);
    }
  };
  return (
    <form aria-busy={busy} className="account-form" onSubmit={submit}>
      <Field
        autoComplete="email"
        disabled={busy}
        label="邮箱"
        name="reset-email"
        type="email"
        value={email}
        onChange={onEmailChange}
      />
      <button className="primary-button" disabled={busy || cooldownSeconds > 0 || !email} type="submit">
        {busy ? "正在发送验证码…" : cooldownSeconds > 0 ? `发送验证码（${cooldownSeconds}秒）` : "发送验证码"}
      </button>
    </form>
  );
}

export function PasswordResetCompleteForm({
  busy,
  cooldownSeconds,
  draft,
  email,
  onDraftChange,
  onError,
  onResend,
  onEditEmail,
  onSubmit,
}: FormStateProps & {
  cooldownSeconds: number;
  draft: PasswordResetCompleteDraft;
  email: string;
  onDraftChange: (draft: PasswordResetCompleteDraft) => void;
  onResend: () => Promise<void>;
  onEditEmail: () => void;
  onSubmit: (request: AccountPasswordResetCompleteRequest) => Promise<void>;
}) {
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || draft.otp.length !== 6 || !validNewPassword(draft.password)) return;
    try {
      await onSubmit({ email, otp: draft.otp, password: draft.password });
    } catch (error) {
      recordUnexpectedFailure("account.password-reset.complete", error);
      onError(error);
    }
  };
  return (
    <form aria-busy={busy} className="account-form" onSubmit={submit}>
      <p className="account-flow-note" role="status">验证码已发送至 {email}</p>
      <OtpField
        busy={busy}
        draft={draft}
        onDraftChange={(otp) => onDraftChange({ ...draft, ...otp })}
      />
      <Field
        autoComplete="new-password"
        disabled={busy}
        label="新密码"
        maxLength={MAX_NEW_PASSWORD_LENGTH}
        minLength={MIN_NEW_PASSWORD_LENGTH}
        name="reset-password"
        type="password"
        value={draft.password}
        onChange={(password) => onDraftChange({ ...draft, password })}
      />
      <button
        className="primary-button"
        disabled={busy || draft.otp.length !== 6 || !validNewPassword(draft.password)}
        type="submit"
      >
        {busy ? "正在重设…" : "重设密码"}
      </button>
      <button
        className="account-return"
        disabled={busy || cooldownSeconds > 0}
        onClick={() => void onResend().catch(onError)}
        type="button"
      >
        {cooldownSeconds > 0 ? `重新发送（${cooldownSeconds}秒）` : "重新发送验证码"}
      </button>
      <button className="account-return" disabled={busy} onClick={onEditEmail} type="button">
        修改邮箱
      </button>
    </form>
  );
}

function OtpField({
  busy,
  draft,
  onDraftChange,
}: {
  busy: boolean;
  draft: OtpDraft;
  onDraftChange: (draft: OtpDraft) => void;
}) {
  return (
    <Field
      autoComplete="one-time-code"
      autoFocus
      disabled={busy}
      inputMode="numeric"
      label="验证码"
      maxLength={6}
      name="otp"
      value={draft.otp}
      onChange={(value) => onDraftChange({ otp: value.replace(/\D/gu, "").slice(0, 6) })}
    />
  );
}

function Field({
  autoComplete,
  autoFocus,
  disabled,
  inputMode,
  label,
  maxLength,
  minLength,
  name,
  onChange,
  type = "text",
  value,
}: {
  autoComplete?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  inputMode?: "numeric";
  label: string;
  maxLength?: number;
  minLength?: number;
  name: string;
  onChange: (value: string) => void;
  type?: string;
  value: string;
}) {
  return (
    <CatalystField.Root>
      <CatalystField.Label className="field" htmlFor={name}>
        <span>{label}</span>
        <CatalystInput
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          disabled={disabled}
          id={name}
          inputMode={inputMode}
          maxLength={maxLength}
          minLength={minLength}
          onValueChange={onChange}
          type={type}
          value={value}
        />
      </CatalystField.Label>
      {minLength !== undefined && maxLength !== undefined ? (
        <CatalystField.Description>密码需为 {minLength}–{maxLength} 个字符。</CatalystField.Description>
      ) : null}
    </CatalystField.Root>
  );
}
