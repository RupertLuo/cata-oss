import { useState, type FormEvent } from "react";

import type {
  McpStdioRecipeResource,
  McpServerResource,
  McpServerTransportRequest,
  McpServerUpsertRequest,
  ProjectResource,
} from "../../local-backend/contracts";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { CatalystRadioGroup } from "../../ui/components/form/CatalystRadioGroup";
import { CatalystTextarea } from "../../ui/components/form/CatalystTextarea";
import { CatalystSelect } from "../../ui/components/select/CatalystSelect";

const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
]);

export function McpServerDialog({
  busy = false,
  onCancel,
  onSubmit,
  projects = [],
  recipes = [],
  server,
}: {
  busy?: boolean;
  onCancel: () => void;
  onSubmit: (name: string, request: McpServerUpsertRequest) => void;
  projects?: ProjectResource[];
  recipes?: McpStdioRecipeResource[];
  server?: McpServerResource;
}) {
  const [name, setName] = useState(server?.name ?? "");
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [required, setRequired] = useState(server?.required ?? false);
  const [transportType, setTransportType] = useState<"stdio" | "http">(
    server?.transport?.type ?? "stdio",
  );
  const managedRecipe = server?.transport?.type === "stdio"
    && server.transport.management.type === "recipe"
    ? server.transport.management
    : null;
  const [recipeKey, setRecipeKey] = useState(() => managedRecipe
    ? `${managedRecipe.recipeId}@${managedRecipe.recipeVersion}`
    : server ? "" : recipeIdentity(recipes[0]));
  const [projectId, setProjectId] = useState(
    managedRecipe?.project?.projectId ?? (server ? "" : (projects[0]?.id ?? "")),
  );
  const [projectRelativePath, setProjectRelativePath] = useState(
    managedRecipe?.project?.relativePath ?? ".",
  );
  const [url, setUrl] = useState(
    server?.transport?.type === "http" ? server.transport.endpointLabel : "",
  );
  const [bearerTokenEnvVar, setBearerTokenEnvVar] = useState(
    server?.transport?.type === "http"
      ? (server.transport.bearerTokenEnvironmentVariable ?? "")
      : "",
  );
  const [headerMappings, setHeaderMappings] = useState(
    server?.transport?.type === "http"
      ? Object.entries(server.transport.headerEnvironmentVariables)
        .map(([header, environmentVariable]) => `${header}=${environmentVariable}`)
        .join("\n")
      : "",
  );
  const [error, setError] = useState<string | null>(null);
  const title = server ? `重新配置 ${server.name}` : "添加 MCP 服务器";
  const selectedRecipe = recipes.find((recipe) => recipeIdentity(recipe) === recipeKey);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const result = buildRequest({
      bearerTokenEnvVar,
      enabled,
      headerMappings,
      name,
      projectId,
      projectRelativePath,
      required,
      selectedRecipe,
      transportType,
      url,
    });
    if (typeof result === "string") {
      setError(result);
      return;
    }
    setError(null);
    onSubmit(result.name, result.request);
  };

  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="integration-dialog-backdrop">
          <CatalystDialog.Popup className="integration-dialog mcp-server-dialog">
            <CatalystDialog.Title>{title}</CatalystDialog.Title>
            {server ? (
              <CatalystDialog.Description>
                本地后端不会向桌面返回原始参数或凭据；重新配置时请填写完整的安全配置。
              </CatalystDialog.Description>
            ) : null}
            <form onSubmit={submit}>
              <CatalystField.Root render={<label />}>
                <span>服务器名称</span>
                <CatalystInput
                  disabled={Boolean(server)}
                  onValueChange={setName}
                  value={name}
                />
              </CatalystField.Root>
              <div className="integration-inline-fields">
                <label className="integration-check">
                  <CatalystCheckbox.Root
                    checked={enabled}
                    onCheckedChange={(checked) => setEnabled(checked)}
                  >
                    <CatalystCheckbox.Indicator />
                  </CatalystCheckbox.Root>
                  启用服务器
                </label>
                <label className="integration-check">
                  <CatalystCheckbox.Root
                    checked={required}
                    onCheckedChange={(checked) => setRequired(checked)}
                  >
                    <CatalystCheckbox.Indicator />
                  </CatalystCheckbox.Root>
                  启动失败时阻止任务
                </label>
              </div>
              <fieldset>
                <legend>传输方式</legend>
                <CatalystRadioGroup.Root
                  onValueChange={(value) => setTransportType(value)}
                  value={transportType}
                >
                  <label className="integration-check">
                    <CatalystRadioGroup.Radio value="stdio">
                      <CatalystRadioGroup.Indicator />
                    </CatalystRadioGroup.Radio>
                    Stdio
                  </label>
                  <label className="integration-check">
                    <CatalystRadioGroup.Radio value="http">
                      <CatalystRadioGroup.Indicator />
                    </CatalystRadioGroup.Radio>
                    HTTPS
                  </label>
                </CatalystRadioGroup.Root>
              </fieldset>
              {transportType === "stdio" ? (
                <>
                  <label>
                    <span>受控配方</span>
                    <CatalystSelect
                      ariaLabel="受控配方"
                      onValueChange={setRecipeKey}
                      options={[
                        { value: "", label: "选择 Cata 配方" },
                        ...recipes.map((recipe) => ({
                          value: recipeIdentity(recipe),
                          label: recipe.displayName,
                        })),
                      ]}
                      value={recipeKey}
                    />
                  </label>
                  {server?.transport?.type === "stdio"
                    && server.transport.management.type === "unmanaged"
                    && !selectedRecipe ? (
                      <p className="integration-form-error" role="alert">
                        此服务器不是 Cata 管理的配方；请选择配方以显式迁移，或取消后删除。
                      </p>
                    ) : null}
                  {selectedRecipe ? (
                    <p className="integration-recipe-summary">
                      Cata 固定生成：{selectedRecipe.runtimeLabel} · {selectedRecipe.packageLabel}
                    </p>
                  ) : null}
                  {selectedRecipe?.requiresProject ? (
                    <label>
                      <span>授权项目</span>
                      <CatalystSelect
                        ariaLabel="授权项目"
                        onValueChange={(value) => {
                          setProjectId(value);
                          setProjectRelativePath(".");
                        }}
                        options={[
                          { value: "", label: "选择项目" },
                          ...projects.map((project) => ({
                            value: project.id,
                            label: project.name,
                          })),
                        ]}
                        value={projectId}
                      />
                    </label>
                  ) : null}
                </>
              ) : (
                <>
                  <CatalystField.Root render={<label />}>
                    <span>HTTPS 地址</span>
                    <CatalystInput
                      onValueChange={setUrl}
                      type="url"
                      value={url}
                    />
                  </CatalystField.Root>
                  <CatalystField.Root render={<label />}>
                    <span>
                      Bearer Token 环境变量名
                      <span aria-hidden="true">（不填写 Token 值）</span>
                    </span>
                    <CatalystInput
                      onValueChange={setBearerTokenEnvVar}
                      value={bearerTokenEnvVar}
                    />
                  </CatalystField.Root>
                  <CatalystField.Root render={<label />}>
                    <span>
                      请求头环境变量映射
                      <span aria-hidden="true">（Header=ENV，每行一个）</span>
                    </span>
                    <CatalystTextarea
                      onChange={(event) => setHeaderMappings(event.currentTarget.value)}
                      value={headerMappings}
                    />
                  </CatalystField.Root>
                </>
              )}
              <p className="integration-security-note">
                这里只保存环境变量名称。Token、Cookie、Authorization 值和其他凭据不会进入桌面状态。
              </p>
              {error ? <p className="integration-form-error" role="alert">{error}</p> : null}
              <div className="integration-dialog-actions">
                <button
                  className="primary-button"
                  disabled={busy || (transportType === "stdio" && !selectedRecipe)}
                  type="submit"
                >保存服务器</button>
                <button className="secondary-button" onClick={onCancel} type="button">取消</button>
              </div>
            </form>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}

function buildRequest(values: {
  bearerTokenEnvVar: string;
  enabled: boolean;
  headerMappings: string;
  name: string;
  projectId: string;
  projectRelativePath: string;
  required: boolean;
  selectedRecipe: McpStdioRecipeResource | undefined;
  transportType: "stdio" | "http";
  url: string;
}): { name: string; request: McpServerUpsertRequest } | string {
  const name = values.name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    return "服务器名称只能包含字母、数字、短横线和下划线。";
  }
  let transport: McpServerTransportRequest;
  if (values.transportType === "stdio") {
    const recipe = values.selectedRecipe;
    if (!recipe) return "请选择 Cata 提供的受控配方。";
    if (recipe.requiresProject && !values.projectId) return "请选择授权项目。";
    transport = {
      type: "stdioRecipe",
      recipeId: recipe.id,
      recipeVersion: recipe.version,
      ...(recipe.requiresProject
        ? { project: { projectId: values.projectId, relativePath: values.projectRelativePath } }
        : {}),
    };
  } else {
    if (!validHttpsUrl(values.url.trim())) {
      return "必须使用不含凭据的 HTTPS 地址，且不能包含查询参数或片段。";
    }
    const bearerTokenEnvVar = values.bearerTokenEnvVar.trim();
    if (bearerTokenEnvVar && !validEnvironmentName(bearerTokenEnvVar)) {
      return "Bearer Token 环境变量名格式无效。";
    }
    const mappings = nonEmptyLines(values.headerMappings).map((line) => {
      const separator = line.indexOf("=");
      return separator === -1
        ? { header: line.trim(), environmentVariable: "" }
        : {
            header: line.slice(0, separator).trim(),
            environmentVariable: line.slice(separator + 1).trim(),
          };
    });
    if (mappings.some(({ header }) => FORBIDDEN_HEADERS.has(header.toLowerCase()))) {
      return "不允许凭据请求头；请使用专用环境变量字段或 OAuth。";
    }
    if (mappings.some(({ header, environmentVariable }) => (
      !/^[A-Za-z0-9-]{1,128}$/.test(header)
      || !validEnvironmentName(environmentVariable)
    ))) {
      return "请求头映射必须使用 Header=ENV 格式。";
    }
    const uniqueHeaders = new Set(mappings.map(({ header }) => header.toLowerCase()));
    if (uniqueHeaders.size !== mappings.length) return "请求头名称不能重复。";
    transport = {
      type: "http",
      url: values.url.trim(),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      envHttpHeaders: mappings,
    };
  }
  return {
    name,
    request: {
      enabled: values.enabled,
      required: values.required,
      transport,
    },
  };
}

function recipeIdentity(recipe: McpStdioRecipeResource | undefined): string {
  return recipe ? `${recipe.id}@${recipe.version}` : "";
}

function nonEmptyLines(value: string): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function validEnvironmentName(value: string): boolean {
  return /^[A-Z_][A-Z0-9_]{0,127}$/.test(value);
}

function validHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && Boolean(url.hostname);
  } catch {
    return false;
  }
}
