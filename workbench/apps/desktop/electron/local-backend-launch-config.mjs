import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL_STORE_RECOVERY_DOMAINS } from "./local-backend-data-paths.mjs";

// Spawn inputs only. Process ownership and startup ordering belong to local-backend-process.
const DEFAULT_SELECTED_CHANNEL_SERVER_URL =
  "http://127.0.0.1:0/disabled-selected-channel";
const DEFAULT_SELECTED_CHANNEL_RSS_SERVER_URL =
  "http://127.0.0.1:0/disabled-rss";

export function validateResolvedVendorForSpawn(
  vendor,
  { desktopPlatform = null } = {},
) {
  const required = [
    "localBackendExecutable",
    "agentRuntime",
    "providerCatalog",
    "privateSkillsRelease",
    "pythonExecutable",
    "funasrBinary",
    "funasrConfig",
  ];
  if (vendor?.platform === "windows-x64") {
    required.push("powershellExecutable", "powershellProfile");
  } else if (vendor?.platform !== "darwin-arm64") {
    throw new Error("Electron vendor platform is invalid.");
  }
  if (
    !/^[0-9a-f]{64}$/u.test(vendor?.runtimeContentId ?? "") ||
    required.some(
      (field) =>
        typeof vendor?.[field] !== "string" || !path.isAbsolute(vendor[field]),
    )
  ) {
    throw new Error("Electron vendor paths are required.");
  }
  if (isWindowsDesktop(vendor, desktopPlatform)) {
    const supervisor = vendor.processSupervisorExecutable;
    let isResolvedRegularFile = false;
    try {
      isResolvedRegularFile =
        typeof supervisor === "string" &&
        path.isAbsolute(supervisor) &&
        statSync(supervisor).isFile() &&
        realpathSync.native(supervisor) === supervisor;
    } catch {
      isResolvedRegularFile = false;
    }
    if (!isResolvedRegularFile) {
      throw new Error(
        "Windows process supervisor must be an absolute resolved regular file.",
      );
    }
  }
  return vendor;
}

export function isWindowsDesktop(vendor, desktopPlatform) {
  return (
    vendor?.platform === "windows-x64" ||
    desktopPlatform === "windows-x64" ||
    desktopPlatform === "win32-x64"
  );
}

export function windowsProcessPath(value, platform = process.platform) {
  if (
    platform !== "win32" ||
    typeof value !== "string" ||
    value.length < 240 ||
    value.startsWith("\\\\?\\")
  ) {
    return value;
  }
  if (!path.win32.isAbsolute(value))
    throw new Error("Windows process path must be absolute.");
  if (value.startsWith("\\\\")) return `\\\\?\\UNC\\${value.slice(2)}`;
  return `\\\\?\\${value}`;
}

export function buildServeArguments({
  agentRuntime,
  providerCatalog,
  privateSkills,
  processSupervisorExecutable,
  runtimeInHostProcessGroup = false,
  rendererOrigin,
  selectedChannelDir,
  conversationWorkspaceRoot,
  pptProDir,
  selectedChannelServerUrl,
  selectedChannelRssServerUrl,
  researchRepositoryDir,
  transferStationDir,
  settingsFile,
  productAccountAuthority = null,
}) {
  if (
    productAccountAuthority !== null &&
    !["live", "mock"].includes(productAccountAuthority)
  ) {
    throw new Error("Electron Product Account authority is invalid.");
  }
  // No --transport: the legacy catalyst-core-service binary defaults to stdio, which the Desktop Host
  // process brokers to the renderer. (TCP is reachable only via `--transport tcp`
  // in the Rust integration tests.)
  return [
    "serve",
    // Compatibility boundary: the Local Backend still exposes the legacy CLI flag expected by
    // released builds, while Workbench names the executable by its actual Agent Runtime role.
    "--app-server",
    agentRuntime,
    "--provider-catalog",
    providerCatalog,
    "--private-skills-release",
    privateSkills,
    ...(processSupervisorExecutable
      ? ["--process-supervisor", processSupervisorExecutable]
      : []),
    // Main owns this group after Backend death. Older Backends reject the required opt-in.
    ...(runtimeInHostProcessGroup ? ["--runtime-in-host-process-group"] : []),
    "--settings-file",
    settingsFile,
    "--selected-channel-dir",
    selectedChannelDir,
    "--conversation-workspace-root",
    conversationWorkspaceRoot,
    "--ppt-pro-dir",
    pptProDir,
    "--selected-channel-server-url",
    selectedChannelServerUrl,
    "--selected-channel-rss-server-url",
    selectedChannelRssServerUrl,
    "--research-repository-dir",
    researchRepositoryDir,
    "--transfer-station-dir",
    transferStationDir,
    "--origin",
    rendererOrigin,
    ...(productAccountAuthority
      ? ["--product-account-authority", productAccountAuthority]
      : []),
    "--shutdown-on-stdin-eof",
  ];
}

export function resolveSelectedChannelServerUrl(value) {
  return resolveHttpsServerUrl(value, DEFAULT_SELECTED_CHANNEL_SERVER_URL);
}

export function resolveSelectedChannelRssServerUrl(value) {
  return resolveHttpsServerUrl(value, DEFAULT_SELECTED_CHANNEL_RSS_SERVER_URL);
}

function resolveHttpsServerUrl(value, defaultValue) {
  if (value === undefined) return defaultValue;
  const rawValue = String(value);
  let url;
  try {
    url = new URL(rawValue);
  } catch {
    throw new Error("Selected Channel server URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    hasUnsafeUrlPath(rawValue)
  ) {
    throw new Error("Selected Channel server URL is invalid.");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.toString();
}

function hasUnsafeUrlPath(value) {
  const schemeEnd = value.indexOf("://");
  if (schemeEnd < 0) return true;
  const pathStart = value.search(/[\\/]/, schemeEnd + 3);
  if (pathStart < 0) return false;
  const rawPath = value.slice(pathStart).split(/[?#]/, 1)[0];
  return rawPath.split(/[\\/]/).some((segment) => {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    return (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    );
  });
}

export function buildLocalBackendEnvironment({
  browserTool,
  codexHome,
  desktopExecutable = null,
  pythonBin = null,
  pythonPath = null,
  fileTools = null,
  pandocBin = null,
  pandocPath = null,
  powershellBin = null,
  powershellProfile = null,
  inheritedEnv = process.env,
  nodePath = process.execPath,
  development = false,
  funasrBinary,
  funasrConfig,
  desktopVersion,
  desktopPlatform,
  localStoreRecoveryApproval = null,
} = {}) {
  if (!browserTool?.url || !browserTool?.token) {
    throw new Error("Electron browser tool capability is required.");
  }
  const loopbackNoProxy = mergeNoProxy(
    inheritedEnv.NO_PROXY,
    inheritedEnv.no_proxy,
  );
  const env = {
    ...inheritedEnv,
    CODEX_HOME: codexHome,
    CATALYST_NODE_PATH: nodePath,
    // This environment belongs only to the Local Backend process tree. It turns the desktop
    // executable into the managed Node host without changing the already-running Electron Main.
    ELECTRON_RUN_AS_NODE: "1",
    CATALYST_BROWSER_MCP_PATH: fileURLToPath(
      new URL("./browser/browser-use-mcp.mjs", import.meta.url),
    ).replace(/app\.asar([\\/])/, "app.asar.unpacked$1"),
    CATALYST_BROWSER_MCP_URL: browserTool.url,
    CATALYST_BROWSER_MCP_TOKEN: browserTool.token,
    CATALYST_BROWSER_TOOL_URL: browserTool.url,
    ...(desktopVersion ? { CATALYST_DESKTOP_VERSION: desktopVersion } : {}),
    CATALYST_BROWSER_TOOL_TOKEN: browserTool.token,
    ...(desktopExecutable
      ? { CATALYST_DESKTOP_EXECUTABLE: desktopExecutable }
      : {}),
    // The browser bridge is a capability-bound loopback server. Preserve every inherited proxy
    // rule while ensuring the local request never leaves the machine or enters a proxy.
    NO_PROXY: loopbackNoProxy,
    no_proxy: loopbackNoProxy,
    PYTHONNOUSERSITE: "1",
    // The agent's exec tool is a descendant of the Local Backend. Put the managed Runtime directories before
    // the inherited PATH so task commands resolve real executables without machine-global setup.
    PATH: [powershellBin, pythonBin, pandocBin, inheritedEnv.PATH]
      .filter(Boolean)
      .join(path.delimiter),
    ...(powershellBin
      ? { CATALYST_POWERSHELL_PATH: path.join(powershellBin, "pwsh.exe") }
      : {}),
    ...(powershellProfile
      ? { CATALYST_POWERSHELL_PROFILE: powershellProfile }
      : {}),
    ...(pythonPath ? { CATALYST_PYTHON_PATH: pythonPath } : {}),
    ...(pandocPath ? { CATALYST_PANDOC_PATH: pandocPath } : {}),
  };
  // Clear inherited discovery hints; only the manifest-verified Desktop bundle supplies these.
  delete env.CATALYST_XLSX_RUNNER_PATH;
  delete env.CATALYST_XLSX_SIDECAR_PATH;
  if (fileTools?.xlsxRunner && fileTools?.xlsxSidecar) {
    env.CATALYST_XLSX_RUNNER_PATH = fileTools.xlsxRunner;
    env.CATALYST_XLSX_SIDECAR_PATH = fileTools.xlsxSidecar;
  }
  delete env.CATALYST_LOCAL_STORE_RECOVERY_APPROVAL;
  if (localStoreRecoveryApproval !== null) {
    if (!LOCAL_STORE_RECOVERY_DOMAINS.includes(localStoreRecoveryApproval)) {
      throw new Error("Local store recovery approval is invalid.");
    }
    env.CATALYST_LOCAL_STORE_RECOVERY_APPROVAL = localStoreRecoveryApproval;
  }
  for (const name of Object.keys(env)) {
    if (
      name.startsWith("OPENCLI_") ||
      name.startsWith("CATALYST_OPENCLI_") ||
      name.startsWith("OFFICECLI_") ||
      name.startsWith("CATALYST_OFFICECLI_")
    )
      delete env[name];
  }
  delete env.CATALYST_OFFICE_PREVIEW_URL;
  delete env.CATALYST_OFFICE_PREVIEW_TOKEN;
  for (const name of Object.keys(env)) {
    if (name.startsWith("CATALYST_CATA_OFFICE_")) delete env[name];
  }
  if (!desktopExecutable) delete env.CATALYST_DESKTOP_EXECUTABLE;
  const hasDevelopmentFunAsr =
    development &&
    typeof env.CATALYST_FUNASR_BIN === "string" &&
    typeof env.CATALYST_FUNASR_CONFIG === "string" &&
    path.isAbsolute(env.CATALYST_FUNASR_BIN) &&
    path.isAbsolute(env.CATALYST_FUNASR_CONFIG);
  if (!hasDevelopmentFunAsr) {
    if (
      typeof funasrBinary !== "string" ||
      typeof funasrConfig !== "string" ||
      !path.isAbsolute(funasrBinary) ||
      !path.isAbsolute(funasrConfig)
    )
      throw new Error("Complete packaged FunASR paths are required.");
    env.CATALYST_FUNASR_BIN = funasrBinary;
    env.CATALYST_FUNASR_CONFIG = funasrConfig;
  }
  for (const name of [
    "CATALYST_RELEASE_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "CATALYST_RUNTIME_LOCK",
    "CATALYST_SKILL_LOCK",
    "CATALYST_RUNTIME_CACHE",
    "CATALYST_DESKTOP_UPDATE_PLATFORM",
    "CATALYST_PRODUCT_ACCOUNT_AUTHORITY",
    "CATALYST_E2E_DATA_ROOT_NONCE",
    "CATALYST_E2E_PRODUCT_ACCOUNT",
    "CATALYST_E2E_SKIP_PRODUCT_LOGIN",
    "CATALYST_TEST_ACCOUNT_EMAIL",
    "CATALYST_TEST_ACCOUNT_PASSWORD",
    "CATALYST_E2E_ACCOUNT_EMAIL",
    "CATALYST_E2E_ACCOUNT_PASSWORD",
    "CATALYST_PRODUCT_SESSION_FILE",
    "CATALYST_DEV_USE_PRODUCTION_HOME",
  ]) {
    delete env[name];
  }
  if (!development && desktopPlatform === "win32-x64") {
    env.CATALYST_DESKTOP_UPDATE_PLATFORM = desktopPlatform;
  }
  // Dev-only override: serve private Skills straight from a plaintext source tree
  // (e.g. the repo's skills/) instead of the signed vendor bundle. The Agent Runtime
  // honours CATALYST_PRIVATE_SKILLS_SOURCE only in debug builds and takes precedence
  // over the pinned release, so editing a Skill and restarting is enough to see it.
  // Ignored in packaged builds; the internal var is never inherited otherwise.
  if (
    development &&
    typeof inheritedEnv.CATALYST_DEV_SKILLS_SOURCE === "string" &&
    inheritedEnv.CATALYST_DEV_SKILLS_SOURCE.length > 0
  ) {
    env.CATALYST_PRIVATE_SKILLS_SOURCE = path.resolve(
      inheritedEnv.CATALYST_DEV_SKILLS_SOURCE,
    );
  } else {
    delete env.CATALYST_PRIVATE_SKILLS_SOURCE;
  }
  return env;
}

function mergeNoProxy(...values) {
  const entries = [];
  const seen = new Set();
  for (const value of [...values, "127.0.0.1", "localhost", "[::1]"]) {
    for (const entry of String(value || "").split(",")) {
      const normalized = entry.trim();
      const key = normalized.toLowerCase();
      if (!normalized || seen.has(key)) continue;
      seen.add(key);
      entries.push(normalized);
    }
  }
  return entries.join(",");
}
