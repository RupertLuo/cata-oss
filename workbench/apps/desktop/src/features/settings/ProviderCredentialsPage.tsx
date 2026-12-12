import { ArrowLeft, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  CredentialEntryResource,
  CredentialStatus,
  ProviderCatalogResource,
} from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { isLegacyFlashModelId } from "../../state/model-selection-policy";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { CredentialDialog } from "./CredentialDialog";
import "./settings.css";

export function ProviderCredentialsPage({
  catalog,
  catalogFailure,
  catalogStatus,
  credentialMutationByProvider,
  credentials,
  onBack,
  onDelete,
  onRefresh,
  onRevalidate,
  onStore,
}: {
  catalog: ProviderCatalogResource | null;
  catalogFailure: AppFailure | null;
  catalogStatus: "idle" | "loading" | "ready" | "error";
  credentialMutationByProvider: Record<string, "store" | "revalidate" | "delete">;
  credentials: CredentialEntryResource[];
  onBack: () => void;
  onDelete: (providerId: string) => Promise<unknown> | unknown;
  onRefresh: () => Promise<unknown> | unknown;
  onRevalidate: (providerId: string) => Promise<unknown> | unknown;
  onStore: (providerId: string, value: string, baseUrl?: string | null) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState<{
    id: string;
    displayName: string;
    baseUrl?: string | null;
    defaultBaseUrl?: string | null;
  } | null>(null);
  const [operationFailure, setOperationFailure] = useState<AppFailure | null>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  useEffect(() => {
    pageRef.current?.focus();
  }, []);
  const credentialById = new Map(credentials.map((entry) => [entry.providerId, entry]));
  return (
    <section
      aria-label="Provider 与凭据"
      className="settings-page"
      ref={pageRef}
      tabIndex={-1}
    >
      <header className="settings-page-header">
        <button aria-label="返回对话" className="utility-button" onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={17} />
        </button>
        <div>
          <h1>DeepSeek API Key</h1>
          <p>配置你的 DeepSeek API Key，支持官方接口或自定义兼容 Base URL。密钥与自定义地址仅保存在本机数据目录的 credentials.json 中（权限 0600，也可通过环境变量 CATALYST_DEEPSEEK_API_KEY / CATALYST_DEEPSEEK_BASE_URL 提供）。</p>
        </div>
        <button disabled={catalogStatus === "loading"} onClick={() => void onRefresh()} type="button">
          <RefreshCw aria-hidden="true" size={15} />
          {catalogStatus === "loading" ? "正在刷新…" : "刷新"}
        </button>
      </header>
      {catalogStatus === "error" ? (
        catalogFailure ? (
          <ErrorNotice compact context="模型服务目录加载失败" failure={catalogFailure} />
        ) : null
      ) : null}
      {operationFailure ? (
        <ErrorNotice compact context="模型服务操作失败" failure={operationFailure} />
      ) : null}
      <ProviderSection title="模型服务">
        {catalog?.modelProviders.map((provider) => (
          <ProviderCard
            busy={credentialMutationByProvider[provider.id]}
            credential={credentialById.get(provider.id)}
            displayName={provider.displayName}
            environmentVariable={credentialById.get(provider.id)?.environmentVariable}
            key={provider.id}
            models={provider.models
              .filter((model) => !isLegacyFlashModelId(model.id))
              .map((model) => model.displayName)}
            onDelete={() => void runSafeAction(
              () => onDelete(provider.id),
              setOperationFailure,
              "settings.credential.delete",
            )}
            onEdit={(button) => {
              const entry = credentialById.get(provider.id);
              openerRef.current = button;
              setEditing({
                id: provider.id,
                displayName: provider.displayName,
                baseUrl: entry?.baseUrl ?? null,
                defaultBaseUrl: entry?.defaultBaseUrl ?? "https://api.deepseek.com",
              });
            }}
            onRevalidate={() => void runSafeAction(
              () => onRevalidate(provider.id),
              setOperationFailure,
              "settings.credential.revalidate",
            )}
            status={credentialById.get(provider.id)?.status ?? provider.credentialStatus}
          />
        )) ?? null}
      </ProviderSection>
      {catalogStatus === "ready" && !catalog ? <p>没有可用的 Provider。</p> : null}
      <CredentialDialog
        currentBaseUrl={editing?.baseUrl ?? null}
        defaultBaseUrl={editing?.defaultBaseUrl ?? "https://api.deepseek.com"}
        displayName={editing?.displayName ?? "Provider"}
        onClose={() => setEditing(null)}
        onStore={(value, baseUrl) => editing
          ? (baseUrl !== undefined
            ? onStore(editing.id, value, baseUrl)
            : onStore(editing.id, value))
          : Promise.resolve()}
        open={editing !== null}
        returnFocusRef={openerRef}
      />
    </section>
  );
}

function ProviderSection({ children, title }: { children: React.ReactNode; title: string }) {
  return (
    <section className="provider-section">
      <h2>{title}</h2>
      <div className="provider-grid">{children}</div>
    </section>
  );
}

function ProviderCard({
  busy,
  credential,
  displayName,
  environmentVariable,
  models,
  onDelete,
  onEdit,
  onRevalidate,
  status,
}: {
  busy?: "store" | "revalidate" | "delete";
  credential?: CredentialEntryResource;
  displayName: string;
  environmentVariable?: string;
  models: string[];
  onDelete: () => void;
  onEdit: (button: HTMLButtonElement) => void;
  onRevalidate: () => void;
  status: CredentialStatus;
}) {
  const readOnly = status === "managed" || status === "environmentOverride";
  return (
    <article aria-label={displayName} className="provider-card">
      <header>
        <div>
          <h3>{displayName}</h3>
          <span className={`credential-status is-${status}`}>
            <ShieldCheck aria-hidden="true" size={14} />{statusLabel(status)}
          </span>
        </div>
        {busy ? <span role="status">正在{operationLabel(busy)}…</span> : null}
      </header>
      {models.length ? <p className="provider-models">{models.join(" · ")}</p> : null}
      {credential ? (
        <div className="provider-endpoint-meta">
          <div className="provider-endpoint-row">
            <span className={`provider-endpoint-badge${credential.baseUrl ? " is-custom" : ""}`}>
              {credential.baseUrl ? "自定义 Base URL" : "官方接口"}
            </span>
            <code className="provider-endpoint-url">
              {credential.baseUrl ?? credential.defaultBaseUrl ?? "https://api.deepseek.com"}
            </code>
          </div>
          <small className="provider-protocol-hint">
            协议：OpenAI Responses API（POST /responses · GET /models）· 搜索：DeepSeek Tools API（/v1/tools/search）
          </small>
        </div>
      ) : null}
      {readOnly ? (
        <p className="provider-readonly">
          {status === "managed"
            ? "由 Cata 管理，只读"
            : `由环境变量 ${environmentVariable ?? "Cata 环境"} 提供，只读`}
        </p>
      ) : (
        <div className="provider-actions">
          <button
            aria-label={`${status === "missing" ? "添加" : "更新"} ${displayName} Credential`}
            disabled={Boolean(busy)}
            onClick={(event) => onEdit(event.currentTarget)}
            type="button"
          >
            {status === "missing" ? "添加" : "更新"}
          </button>
          {status !== "missing" ? (
            <>
              <button disabled={Boolean(busy)} onClick={onRevalidate} type="button">
                <RefreshCw aria-hidden="true" size={14} />重新验证
              </button>
              <button disabled={Boolean(busy)} onClick={onDelete} type="button">
                <Trash2 aria-hidden="true" size={14} />删除
              </button>
            </>
          ) : null}
        </div>
      )}
      {credential ? <small>配置入口：{credential.environmentVariable}</small> : null}
    </article>
  );
}

function statusLabel(status: CredentialStatus): string {
  return {
    missing: "未配置",
    verified: "已验证",
    unverified: "待验证",
    managed: "受管",
    environmentOverride: "环境变量",
  }[status];
}

function operationLabel(operation: "store" | "revalidate" | "delete"): string {
  return { store: "保存", revalidate: "验证", delete: "删除" }[operation];
}

async function runSafeAction(
  action: () => Promise<unknown> | unknown,
  setFailure: (value: AppFailure | null) => void,
  operation: string,
): Promise<void> {
  setFailure(null);
  try {
    await action();
  } catch (error) {
    recordFailure(operation, error);
    setFailure(toAppFailure(error, {
      status: null,
      code: "credential_request_failed",
      message: "Provider Credential 操作未完成。",
      action: "请检查 Provider 配置后重试。",
      retryable: null,
      diagnostic: null,
    }));
  }
}
