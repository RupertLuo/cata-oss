import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderCatalogResource } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-client";
import { ProviderCredentialsPage } from "./ProviderCredentialsPage";

afterEach(cleanup);

const catalog: ProviderCatalogResource = {
  defaultModel: "deepseek/deepseek-v4-pro",
  modelProviders: [{
    id: "deepseek",
    displayName: "DeepSeek",
    selectable: true,
    credentialStatus: "verified",
    models: [{ id: "deepseek/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", reserved: false }],
  }, {
    id: "managed",
    displayName: "Managed AI",
    selectable: true,
    credentialStatus: "managed",
    models: [{ id: "managed/model", displayName: "Managed Model", reserved: false }],
  }],
  searchServices: [{ id: "tavily", displayName: "Tavily", credentialStatus: "missing" }],
};

const catalogFailure = {
  status: 503,
  code: "catalog_unavailable",
  message: "Provider catalog is unavailable.",
  action: "Reconnect Cata Local Backend and refresh Providers.",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "PROVIDER_READ_FAILED",
    rawMessage: "Provider inventory could not be read.",
    rawAction: null,
  },
};

describe("ProviderCredentialsPage", () => {
  it("renders the exact Provider catalog failure", () => {
    render(
      <ProviderCredentialsPage
        catalog={null}
        catalogFailure={catalogFailure}
        catalogStatus="error"
        credentialMutationByProvider={{}}
        credentials={[]}
        onBack={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={vi.fn()}
        onRevalidate={vi.fn()}
        onStore={vi.fn()}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("模型服务目录暂时不可用。");
    expect(alert).toHaveTextContent("请重新连接 Cata 本地服务后刷新。");
    expect(alert).not.toHaveTextContent(catalogFailure.message);
    expect(alert).not.toHaveTextContent("PROVIDER_READ_FAILED");
    expect(screen.getByText("PROVIDER_READ_FAILED")).not.toBeVisible();
  });

  it("groups only public metadata and hides mutation controls for managed entries", () => {
    render(
      <ProviderCredentialsPage
        catalog={catalog}
        catalogFailure={null}
        catalogStatus="ready"
        credentialMutationByProvider={{}}
        credentials={[
          {
            providerId: "deepseek",
            displayName: "DeepSeek",
            group: "modelProviders",
            environmentVariable: "CATALYST_DEEPSEEK_API_KEY",
            status: "verified",
          },
          {
            providerId: "managed",
            displayName: "Managed AI",
            group: "modelProviders",
            environmentVariable: "CATALYST_MANAGED_API_KEY",
            status: "managed",
          },
          {
            providerId: "tavily",
            displayName: "Tavily",
            group: "searchServices",
            environmentVariable: "CATALYST_TAVILY_API_KEY",
            status: "missing",
          },
        ]}
        onBack={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={vi.fn()}
        onRevalidate={vi.fn()}
        onStore={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "模型服务" })).toBeVisible();
    const managed = screen.getByRole("article", { name: "Managed AI" });
    expect(within(managed).getByText("由 Cata 管理，只读")).toBeVisible();
    expect(within(managed).queryByRole("button")).toBeNull();
    expect(document.body.textContent).not.toMatch(/value|prefix|credential-sentinel/i);
  });

  it("opens secure input and supports custom Base URL mode with protocol documentation", async () => {
    const onStore = vi.fn(async () => undefined);
    render(
      <ProviderCredentialsPage
        catalog={catalog}
        catalogFailure={null}
        catalogStatus="ready"
        credentialMutationByProvider={{}}
        credentials={[
          {
            providerId: "deepseek",
            displayName: "DeepSeek",
            group: "modelProviders",
            environmentVariable: "CATALYST_DEEPSEEK_API_KEY",
            status: "verified",
            baseUrl: "https://gateway.example.com/v1",
            defaultBaseUrl: "https://api.deepseek.com",
          },
        ]}
        onBack={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={vi.fn()}
        onRevalidate={vi.fn()}
        onStore={onStore}
      />,
    );
    expect(screen.getByText("自定义 Base URL")).toBeVisible();
    expect(screen.getByText("https://gateway.example.com/v1")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "更新 DeepSeek Credential" }));
    const dialog = screen.getByRole("dialog", { name: "更新 DeepSeek Credential" });
    expect(dialog).toBeVisible();
    expect(within(dialog).getByRole("radio", { name: "自定义 Base URL" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(within(dialog).getByText(/OpenAI Responses API/u)).toBeVisible();
    expect(within(dialog).getByText(/DeepSeek Tools API/u)).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText("API Base URL（DeepSeek 兼容接口）"), {
      target: { value: "https://proxy.example.com/v1/" },
    });
    fireEvent.change(within(dialog).getByLabelText("DeepSeek Credential"), {
      target: { value: "sk-custom-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并验证" }));

    expect(onStore).toHaveBeenCalledWith(
      "deepseek",
      "sk-custom-key",
      "https://proxy.example.com/v1",
    );
  });

  it("shows the sanitized message and action when revalidation fails", async () => {
    render(
      <ProviderCredentialsPage
        catalog={catalog}
        catalogFailure={null}
        catalogStatus="ready"
        credentialMutationByProvider={{}}
        credentials={[]}
        onBack={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={vi.fn()}
        onRevalidate={vi.fn(async () => {
          throw new LocalApiError(502, {
            code: "credential_validation_failed",
            message: "raw credential-sentinel",
            action: "检查 Provider 后重试。",
          });
        })}
        onStore={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重新验证" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("访问凭据验证失败。");
    expect(screen.getByRole("alert")).toHaveTextContent("请检查模型服务配置后重试。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("raw credential-sentinel");
  });
});
