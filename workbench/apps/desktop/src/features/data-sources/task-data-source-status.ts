import type {
  AccountSnapshot,
  CredentialStatus,
  ProviderCatalogResource,
} from "../../local-backend/contracts/account";
import type { McpServerResource } from "../../local-backend/contracts/integrations";

export interface TaskSourceStatusContext {
  account?: AccountSnapshot;
  providerCatalog?: ProviderCatalogResource | null;
  catalogStatus?: "idle" | "loading" | "ready" | "error";
  servers?: McpServerResource[];
}
export interface TaskSourceStatus {
  summary: string;
  details: Array<{ label: string; value: string }>;
}

const freshness = {
  label: "数据时间",
  value: "源数据更新时间、延迟与额度未知，以具体查询返回为准。",
};
const credentialLabels: Record<CredentialStatus, string> = {
  missing: "缺少凭据",
  verified: "凭据已有验证记录",
  unverified: "已保存凭据，尚未验证",
  managed: "已配置托管凭据",
  environmentOverride: "已配置环境凭据",
};

function accountLimitation(account?: AccountSnapshot): string | undefined {
  if (!account) return "当前账号状态未知";
  if (account.authoritySource === "lastKnownGood")
    return "账号服务离线，授权待重新确认";
  if (!account.authenticated || account.access !== "active") {
    return {
      signedOut: "请先登录账号",
      inviteRequired: "账号尚未开通访问",
      expired: "账号访问已过期",
      revoked: "账号访问已撤销",
      switching: "正在切换账号",
      active: "账号状态待确认",
    }[account.access];
  }
  if (account.authoritySource !== "live") return "账号授权状态待确认";
  return undefined;
}

/** Inventory and credential configuration are observations, never proof of vendor entitlement or freshness. */
export function mcpSourceStatus(
  server: McpServerResource,
  account?: AccountSnapshot,
): TaskSourceStatus {
  const limitation = accountLimitation(account);
  const auth =
    server.authStatus === "notLoggedIn"
      ? "需要登录授权"
      : server.authStatus === "oauth"
        ? "已配置 OAuth 会话；订阅权益待查询确认"
        : server.authStatus === "bearerToken"
          ? "已配置访问令牌；订阅权益待查询确认"
          : "服务未提供可核验的认证状态";
  const inventory = `${server.toolNames.length} 项工具、${server.resourceCount} 项资源、${server.resourceTemplateCount} 项资源模板`;
  return {
    summary:
      limitation ??
      (server.enabled === false
        ? "连接已停用"
        : server.authStatus === "notLoggedIn"
          ? "需要登录授权"
          : server.toolNames.length
            ? `已发现 ${server.toolNames.length} 项工具`
            : "连接状态未知"),
    details: [
      { label: "授权", value: limitation ?? auth },
      { label: "覆盖", value: `已发现 ${inventory}；具体数据覆盖与权限未知。` },
      {
        label: "连接",
        value:
          server.enabled === false
            ? "设置中已停用，不会启用该连接。"
            : "工具目录不代表服务当前可访问，尚无查询健康状态。",
      },
      freshness,
    ],
  };
}

export function builtInSourceStatus(
  kind: "marketData" | "webSearch" | "research",
  context: TaskSourceStatusContext,
): TaskSourceStatus {
  const limitation = accountLimitation(context.account);
  if (kind === "research") {
    const server = context.servers?.find((value) => value.name === "cata_news");
    if (server) return mcpSourceStatus(server, context.account);
    return {
      summary: limitation ?? "资料工具状态未知",
      details: [
        { label: "授权", value: limitation ?? "具体资料的读取权限尚未核验。" },
        {
          label: "覆盖",
          value: "研究资料与新闻工具目录尚不可用，内容覆盖未知。",
        },
        { label: "连接", value: "尚无实际查询结果，健康状态未知。" },
        freshness,
      ],
    };
  }
  if (kind === "marketData")
    return {
      summary: limitation ?? "数据授权待查询确认",
      details: [
        {
          label: "授权",
          value:
            limitation ??
            "产品登录不代表获得全部财务数据；当前数据集权限未知。",
        },
        {
          label: "覆盖",
          value: "以工具登记的数据集和本次查询为准，账号可用市场与期间未知。",
        },
        {
          label: "连接",
          value: "尚无该数据源的凭据与连接状态，需实际查询确认。",
        },
        freshness,
      ],
    };
  const services =
    context.catalogStatus === "ready" && !limitation
      ? context.providerCatalog?.searchServices
      : undefined;
  const browser = context.servers?.find(
    (value) => value.name === "cata_browser",
  );
  const credentials = services?.length
    ? services
        .map(
          (service) =>
            `${service.displayName}：${credentialLabels[service.credentialStatus]}`,
        )
        .join("；")
    : undefined;
  const allMissing =
    services?.length &&
    services.every((service) => service.credentialStatus === "missing");
  return {
    summary:
      limitation ??
      (context.catalogStatus === "error"
        ? "检索服务状态读取失败"
        : allMissing
          ? "检索凭据缺失"
          : credentials
            ? "检索凭据状态已读取"
            : "检索服务状态未知"),
    details: [
      {
        label: "凭据",
        value: limitation ?? credentials ?? "未获取检索服务凭据状态。",
      },
      {
        label: "覆盖",
        value: `${services?.length ? `当前检索服务：${services.map((service) => service.displayName).join("、")}。` : "检索服务目录未知。"}${browser ? `浏览器已发现 ${browser.toolNames.length} 项工具。` : "浏览器工具状态未知。"}可访问网站与资料范围以查询结果为准。`,
      },
      {
        label: "连接",
        value:
          "凭据配置不代表服务当前可访问，授权、额度与网络结果需实际查询确认。",
      },
      freshness,
    ],
  };
}
