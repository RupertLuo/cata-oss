import {
  type FormEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

type EndpointMode = "official" | "custom";

function isValidCustomBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

export function CredentialDialog({
  currentBaseUrl = null,
  defaultBaseUrl = "https://api.deepseek.com",
  displayName,
  onClose,
  onStore,
  open,
  returnFocusRef,
}: {
  currentBaseUrl?: string | null;
  defaultBaseUrl?: string;
  displayName: string;
  onClose: () => void;
  onStore: (value: string, baseUrl?: string | null) => Promise<unknown>;
  open: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const [value, setValue] = useState("");
  const [mode, setMode] = useState<EndpointMode>(currentBaseUrl ? "custom" : "official");
  const [customBaseUrl, setCustomBaseUrl] = useState(currentBaseUrl ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  useEffect(() => {
    if (open) {
      setMode(currentBaseUrl ? "custom" : "official");
      setCustomBaseUrl(currentBaseUrl ?? "");
      setFailure(null);
    } else {
      setValue("");
      setCustomBaseUrl("");
      setMode("official");
      setBusy(false);
      setFailure(null);
      locked.current = false;
    }
  }, [currentBaseUrl, open]);
  if (!open) return null;

  const customUrlInvalid = mode === "custom" && !isValidCustomBaseUrl(customBaseUrl);
  const effectivePreviewBase = (
    mode === "custom" && customBaseUrl.trim()
      ? customBaseUrl.trim()
      : defaultBaseUrl
  ).replace(/\/+$/, "");

  const close = () => {
    setValue("");
    setFailure(null);
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const secret = value;
    if (!secret.trim() || customUrlInvalid || locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailure(null);
    let succeeded = false;
    const nextBaseUrl = mode === "custom"
      ? customBaseUrl.trim().replace(/\/+$/, "")
      : undefined;
    try {
      if (nextBaseUrl !== undefined) {
        await onStore(secret, nextBaseUrl);
      } else {
        await onStore(secret);
      }
      succeeded = true;
    } catch (error) {
      recordFailure("settings.credential.store", error);
      setFailure(credentialFailure(error, secret));
    } finally {
      setValue("");
      setBusy(false);
      locked.current = false;
    }
    if (succeeded) close();
  };
  return (
    <CatalystDialog.Root
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !locked.current) close();
      }}
      open={open}
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="settings-dialog-backdrop">
          <CatalystDialog.Popup
            className="settings-dialog"
            finalFocus={returnFocusRef ?? true}
            initialFocus={inputRef}
          >
            <form autoComplete="off" onSubmit={submit}>
              <CatalystDialog.Title>
                更新 {displayName} Credential
              </CatalystDialog.Title>
              <CatalystDialog.Description>
                Credential 只会发送给本机 Cata 本地后端，不会保存在桌面状态或日志中。
              </CatalystDialog.Description>
              <div
                aria-label="接口模式"
                className="credential-mode-switch"
                role="radiogroup"
              >
                <button
                  aria-checked={mode === "official"}
                  className={`credential-mode-option${mode === "official" ? " is-active" : ""}`}
                  disabled={busy}
                  onClick={() => setMode("official")}
                  role="radio"
                  type="button"
                >
                  官方 DeepSeek API
                </button>
                <button
                  aria-checked={mode === "custom"}
                  className={`credential-mode-option${mode === "custom" ? " is-active" : ""}`}
                  disabled={busy}
                  onClick={() => setMode("custom")}
                  role="radio"
                  type="button"
                >
                  自定义 Base URL
                </button>
              </div>
              {mode === "custom" ? (
                <CatalystField.Root>
                  <CatalystField.Label>
                    <span>API Base URL（DeepSeek 兼容接口）</span>
                    <CatalystInput
                      autoComplete="off"
                      disabled={busy}
                      name="catalyst-base-url"
                      onValueChange={setCustomBaseUrl}
                      placeholder="https://your-gateway.example.com/v1"
                      spellCheck={false}
                      type="url"
                      value={customBaseUrl}
                    />
                  </CatalystField.Label>
                  {customBaseUrl.trim() && customUrlInvalid ? (
                    <small className="credential-field-error">
                      请输入有效的 HTTP(S) Base URL（不可包含账号密码、查询参数或空格）。
                    </small>
                  ) : null}
                </CatalystField.Root>
              ) : null}
              <div className="credential-protocol-note">
                <strong>接口协议说明</strong>
                <ul>
                  <li>
                    <b>模型推理（必需）</b>：兼容 <code>OpenAI Responses API</code>（DeepSeek Responses 协议，非 <code>/chat/completions</code>），自动请求{" "}
                    <code>POST {effectivePreviewBase}/responses</code> 与{" "}
                    <code>GET {effectivePreviewBase}/models</code>，使用{" "}
                    <code>Authorization: Bearer</code> 鉴权。
                  </li>
                  <li>
                    <b>模型 ID</b>：<code>deepseek-flash</code>、<code>deepseek-v4-pro</code>。
                  </li>
                  <li>
                    <b>联网搜索（可选）</b>：使用 <code>DeepSeek Tools API</code>（
                    <code>POST {effectivePreviewBase.endsWith("/v1") ? effectivePreviewBase : `${effectivePreviewBase}/v1`}/tools/search</code>{" "}
                    与 <code>/tools/fetch</code>）。若中转服务未转发该接口，仅联网搜索受影响，不影响普通对话。
                  </li>
                </ul>
              </div>
              <CatalystField.Root>
                <CatalystField.Label>
                  <span>{displayName} Credential</span>
                  <CatalystInput
                    autoComplete="new-password"
                    disabled={busy}
                    name="catalyst-credential"
                    onValueChange={setValue}
                    ref={inputRef}
                    spellCheck={false}
                    type="password"
                    value={value}
                  />
                </CatalystField.Label>
              </CatalystField.Root>
              {failure ? (
                <ErrorNotice compact context="访问凭据验证失败" failure={failure} />
              ) : null}
              <div className="settings-dialog-actions">
                <button disabled={busy} onClick={close} type="button">取消</button>
                <button disabled={busy || !value.trim() || customUrlInvalid} type="submit">
                  {busy ? "正在验证…" : "保存并验证"}
                </button>
              </div>
            </form>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}

function credentialFailure(error: unknown, secret: string): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code: "credential_validation_failed",
    message: "Credential 验证失败。",
    action: "请检查 Provider 配置后重试。",
    retryable: null,
    diagnostic: null,
  });
  const secrets = [...new Set([secret, secret.trim()])].filter(Boolean);
  const safe = (value: string | null, fallback: string | null) =>
    value && secrets.some((candidate) => value.includes(candidate))
      ? fallback
      : value;
  return {
    ...failure,
    code: safe(failure.code, "credential_validation_failed")!,
    message: safe(failure.message, "Credential 验证失败。")!,
    action: safe(failure.action, "请检查 Provider 配置后重试。"),
    diagnostic: failure.diagnostic ? {
      ...failure.diagnostic,
      rawCode: safe(failure.diagnostic.rawCode, null),
      rawMessage: safe(failure.diagnostic.rawMessage, null),
      rawAction: safe(failure.diagnostic.rawAction, null),
    } : null,
  };
}
