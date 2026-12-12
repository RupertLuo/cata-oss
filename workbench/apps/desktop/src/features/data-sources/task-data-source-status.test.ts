import { expect, it } from "vitest";
import type {
  AccountSnapshot,
  ProviderCatalogResource,
} from "../../local-backend/contracts/account";
import type { McpServerResource } from "../../local-backend/contracts/integrations";
import {
  builtInSourceStatus,
  mcpSourceStatus,
} from "./task-data-source-status";

const account: AccountSnapshot = {
  authenticated: true,
  access: "active",
  accountId: "owner",
  accountEpoch: 1,
  authoritySource: "live",
  capabilities: [],
};
const providerCatalog: ProviderCatalogResource = {
  defaultModel: "example/model",
  modelProviders: [],
  searchServices: [
    {
      id: "search",
      displayName: "Search service",
      credentialStatus: "managed",
    },
  ],
};
const server: McpServerResource = {
  name: "Research source",
  enabled: true,
  required: false,
  transport: null,
  serverName: null,
  serverVersion: null,
  authStatus: "oauth",
  toolNames: ["search", "read"],
  resourceCount: 3,
  resourceTemplateCount: 1,
};

it("does not treat an active product account as financial-data entitlement", () => {
  const status = builtInSourceStatus("marketData", { account });
  expect(status.summary).toBe("数据授权待查询确认");
  expect(
    status.details.find((detail) => detail.label === "授权")?.value,
  ).toContain("当前数据集权限未知");
  expect(
    status.details.find((detail) => detail.label === "数据时间")?.value,
  ).toContain("源数据更新时间、延迟与额度未知");
});

it("uses actual search credential status without equating it with service health", () => {
  const status = builtInSourceStatus("webSearch", {
    account,
    providerCatalog,
    catalogStatus: "ready",
  });
  expect(status.details.find((detail) => detail.label === "凭据")?.value).toBe(
    "Search service：已配置托管凭据",
  );
  expect(
    status.details.find((detail) => detail.label === "连接")?.value,
  ).toContain("不代表服务当前可访问");
  expect(
    builtInSourceStatus("webSearch", {
      account,
      catalogStatus: "ready",
      providerCatalog: {
        ...providerCatalog,
        searchServices: [
          { ...providerCatalog.searchServices[0], credentialStatus: "missing" },
        ],
      },
    }).summary,
  ).toBe("检索凭据缺失");
});

it("does not reuse cached credential claims when the catalog fails or account authority is offline", () => {
  for (const context of [
    { account, providerCatalog, catalogStatus: "error" as const },
    {
      account: { ...account, authoritySource: "lastKnownGood" as const },
      providerCatalog,
      catalogStatus: "ready" as const,
    },
    {
      account: { ...account, authoritySource: undefined },
      providerCatalog,
      catalogStatus: "ready" as const,
    },
    {
      account: {
        ...account,
        authenticated: false,
        access: "switching" as const,
      },
      providerCatalog,
      catalogStatus: "ready" as const,
    },
  ]) {
    const serialized = JSON.stringify(
      builtInSourceStatus("webSearch", context),
    );
    expect(serialized).not.toContain("Search service");
    expect(serialized).not.toContain("已配置托管凭据");
  }
});

it("reports MCP inventory and OAuth configuration separately from entitlement and data freshness", () => {
  const status = mcpSourceStatus(server, account);
  expect(status.summary).toBe("已发现 2 项工具");
  expect(
    status.details.find((detail) => detail.label === "覆盖")?.value,
  ).toContain("2 项工具、3 项资源、1 项资源模板");
  expect(
    status.details.find((detail) => detail.label === "授权")?.value,
  ).toContain("订阅权益待查询确认");
  expect(
    status.details.find((detail) => detail.label === "数据时间")?.value,
  ).toContain("未知");
  expect(mcpSourceStatus({ ...server, enabled: false }, account).summary).toBe(
    "连接已停用",
  );
  expect(
    mcpSourceStatus({ ...server, authStatus: "notLoggedIn" }, account).summary,
  ).toBe("需要登录授权");
});

it("uses the existing managed news inventory and degrades missing props explicitly", () => {
  expect(
    builtInSourceStatus("research", {
      account,
      servers: [{ ...server, name: "cata_news" }],
    }).summary,
  ).toBe("已发现 2 项工具");
  expect(builtInSourceStatus("research", {}).summary).toBe("当前账号状态未知");
  expect(builtInSourceStatus("webSearch", {}).summary).toBe("当前账号状态未知");
});
