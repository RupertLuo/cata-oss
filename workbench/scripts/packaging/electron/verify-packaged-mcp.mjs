import { spawnSync } from "node:child_process";
import path from "node:path";

// Exercise the same unpacked stdio entrypoint used by the Local Backend, without
// starting a Backend, opening user data, or making tool/network requests.
export function verifyPackagedMcpEntrypoints(resourcesRoot, nodeExecutable = process.execPath) {
  const entrypoint = path.join(resourcesRoot, "app.asar.unpacked", "electron", "browser", "browser-use-mcp.mjs");
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "package-check", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((request) => JSON.stringify(request)).join("\n") + "\n";
  const verified = [];
  for (const [args, serverName, toolNames] of [
    [[], "cata-browser", ["js", "js_reset"]],
    [["--visualizations"], "cata-visualizations", ["inspect", "capabilities"]],
    [["--ppt-pro"], "cata-ppt-pro", ["list_templates", "prepare_template"]],
    [["--news"], "cata-news", ["query"]],
    [["--private-markets"], "cata-private-markets", ["market_coverage", "market_datasets", "market_schema", "vc_search", "primary_market_search", "ma_search", "ma_event_details", "market_query", "company_search", "company_profile", "related_records"]],
  ]) {
    const child = spawnSync(nodeExecutable, [entrypoint, ...args], {
      cwd: resourcesRoot,
      input,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ELECTRON_RUN_AS_NODE: "1",
        CATALYST_BROWSER_MCP_URL: "http://127.0.0.1:1",
        CATALYST_BROWSER_MCP_TOKEN: "package-check-only",
      },
    });
    if (child.error || child.status !== 0) {
      throw new Error(`Packaged MCP ${serverName} could not start: ${child.error?.message ?? child.stderr}`);
    }
    const replies = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
    const initialized = replies.find((reply) => reply.id === 1);
    const listed = replies.find((reply) => reply.id === 2);
    if (initialized?.result?.serverInfo?.name !== serverName
      || initialized?.result?.protocolVersion !== "2024-11-05"
      || JSON.stringify(listed?.result?.tools?.map((tool) => tool.name)) !== JSON.stringify(toolNames)) {
      throw new Error(`Packaged MCP ${serverName} failed initialize/tools/list verification.`);
    }
    verified.push(serverName);
  }
  return verified;
}
