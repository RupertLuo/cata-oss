#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function contained(root, relative, label) {
  if (typeof relative !== "string" || !relative || path.isAbsolute(relative)) {
    throw new Error(`${label} path is invalid`);
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, ...relative.split("/"));
  if (resolved === base || !resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error(`${label} escaped its root`);
  }
  return resolved;
}

async function regularFile(file, label) {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} is missing`);
  return metadata;
}

async function run(executable, args, options = {}) {
  const result = await execFileAsync(executable, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeout ?? 60_000,
    windowsHide: true,
  });
  return result.stdout.trim();
}

async function verifyManagedRuntime(catalystRoot, active, desktopExecutable) {
  const agentRuntime = contained(catalystRoot, active.appServer, "Agent Runtime");
  const releaseRoot = path.dirname(path.dirname(agentRuntime));
  const runtime = path.join(releaseRoot, "runtime");
  const pythonRoot = path.join(runtime, "python");
  const pythonIdentity = JSON.parse(await readFile(path.join(pythonRoot, "runtime.lock.json"), "utf8"));
  const python = contained(pythonRoot, pythonIdentity?.executable, "Python Runtime");
  const powershell = path.join(runtime, "powershell", "7", "pwsh.exe");
  await regularFile(desktopExecutable, "Electron Node host");
  await regularFile(python, "Python Runtime");
  await regularFile(powershell, "PowerShell Runtime");
  const electronNodeEnvironment = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  if (await run(desktopExecutable, ["-e", "process.stdout.write('CATALYST_NODE_OK')"], {
    cwd: runtime,
    env: electronNodeEnvironment,
  })
    !== "CATALYST_NODE_OK") {
    throw new Error("Electron Node host smoke failed");
  }
  const pythonProbe = [
    "import importlib, json, sys",
    "for name in ['docx', 'lxml.etree', 'openpyxl', 'pdf2image', 'PIL.Image', 'pptx', 'xlsxwriter']:",
    "    importlib.import_module(name)",
    "print(json.dumps({'version': '.'.join(map(str, sys.version_info[:3]))}))",
  ].join("\n");
  const pythonResult = JSON.parse(await run(python, ["-I", "-c", pythonProbe], { cwd: runtime }));
  if (pythonResult.version !== pythonIdentity.pythonVersion) {
    throw new Error("Python Runtime version mismatch");
  }
  const taskShellEnvironment = {
    ...process.env,
    PATH: [
      path.join(releaseRoot, "codex-path"),
      path.dirname(powershell),
      path.dirname(python),
      process.env.PATH,
    ].filter(Boolean).join(path.delimiter),
  };
  for (const [command, expected] of Object.entries({ pwsh: powershell, python })) {
    const candidates = (await run("where.exe", [command], {
      cwd: runtime,
      env: taskShellEnvironment,
    })).split(/\r?\n/u).filter(Boolean);
    const resolved = candidates[0];
    if (!resolved || path.resolve(resolved).toLowerCase() !== path.resolve(expected).toLowerCase()) {
      throw new Error(`${command} resolves outside the managed Runtime`);
    }
  }
  const shellProbe = await run(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'\nWrite-Output 'CATALYST_TASK_SHELL_OK'",
  ], { cwd: runtime, env: taskShellEnvironment });
  if (shellProbe !== "CATALYST_TASK_SHELL_OK") {
    throw new Error("PowerShell Runtime multiline command smoke failed");
  }
  return { python, powershell };
}

async function verifyFunAsr(catalystRoot, active) {
  const binary = contained(catalystRoot, active.funasrBinary, "FunASR binary");
  const config = contained(catalystRoot, active.funasrConfig, "FunASR config");
  const funasrRoot = path.dirname(path.dirname(binary));
  if (config !== path.join(funasrRoot, "config.json")) {
    throw new Error("FunASR config is outside the selected local Runtime");
  }
  const sidecar = path.join(funasrRoot, "bin", "nano", "catalyst-funasr-nano-sidecar.exe");
  await Promise.all([
    regularFile(binary, "FunASR binary"),
    regularFile(sidecar, "FunASR sidecar"),
    regularFile(config, "FunASR config"),
  ]);
  if ((await readdir(funasrRoot)).includes("models")) {
    throw new Error("FunASR Runtime must not bundle models");
  }
  const libraries = await readdir(path.join(funasrRoot, "bin"), { recursive: true });
  if (!libraries.some((entry) => entry.endsWith(".dll"))) {
    throw new Error("FunASR libraries are missing");
  }
  const licenses = await readdir(path.join(funasrRoot, "licenses"));
  if (!licenses.some((entry) => /license/iu.test(entry))) {
    throw new Error("FunASR licenses are missing");
  }
  await run(binary, ["--help"], { cwd: funasrRoot });
  await run(binary, ["finish-live", "--help"], { cwd: funasrRoot });
}

function readBootstrap(child) {
  return new Promise((resolve, reject) => {
    let stdout = Buffer.alloc(0);
    let stderrBytes = 0;
    const timeout = setTimeout(() => finish(new Error("Local Backend handshake timed out")), 120_000);
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const finish = (error, value) => {
      cleanup();
      if (error) reject(error); else resolve(value);
    };
    const onError = () => finish(new Error("Local Backend process failed"));
    const onExit = (code) => finish(new Error(`Local Backend exited before readiness (${code})`));
    const onData = (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length > 64 * 1024) return finish(new Error("Local Backend bootstrap is oversized"));
      const newline = stdout.indexOf(10);
      if (newline < 0) return;
      try {
        const value = JSON.parse(stdout.subarray(0, newline).toString("utf8"));
        if (value.t !== "bootstrap" || value.apiVersion !== "v1"
          || !value.serviceInstanceId || !value.capabilityToken) {
          return finish(new Error("Local Backend bootstrap is invalid"));
        }
        finish(null, value);
      } catch {
        finish(new Error("Local Backend bootstrap JSON is invalid"));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk) => { stderrBytes += chunk.length; if (stderrBytes > 64 * 1024) child.kill(); });
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Local Backend shutdown timed out")), timeoutMs)),
  ]);
}

function installedBrowserMcp(catalystRoot) {
  return path.join(
    path.dirname(catalystRoot),
    "app.asar.unpacked",
    "electron",
    "browser",
    "browser-use-mcp.mjs",
  );
}

async function verifyBrowserMcp(catalystRoot, desktopExecutable) {
  const browserMcp = installedBrowserMcp(catalystRoot);
  await regularFile(browserMcp, "Browser MCP");
  const child = spawn(desktopExecutable, [browserMcp], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      CATALYST_BROWSER_MCP_URL: "http://127.0.0.1:9",
      CATALYST_BROWSER_MCP_TOKEN: "release-smoke-token",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderrBytes = 0;
  try {
    const responses = await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => finish(new Error("Browser MCP handshake timed out")),
        15_000,
      );
      const cleanup = () => {
        clearTimeout(timeout);
        child.stdout.off("data", onData);
        child.off("error", onError);
        child.off("exit", onExit);
      };
      const finish = (error, value) => {
        cleanup();
        if (error) reject(error); else resolve(value);
      };
      const onError = () => finish(new Error("Browser MCP process failed"));
      const onExit = (code) => finish(new Error(`Browser MCP exited before readiness (${code})`));
      const onData = (chunk) => {
        stdout += chunk.toString("utf8");
        if (Buffer.byteLength(stdout) > 64 * 1024) {
          finish(new Error("Browser MCP handshake is oversized"));
          return;
        }
        const lines = stdout.split("\n").filter(Boolean);
        if (lines.length < 2) return;
        try {
          finish(null, lines.slice(0, 2).map((line) => JSON.parse(line)));
        } catch {
          finish(new Error("Browser MCP handshake JSON is invalid"));
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", (chunk) => {
        stderrBytes += chunk.length;
        if (stderrBytes > 64 * 1024) child.kill();
      });
      child.once("error", onError);
      child.once("exit", onExit);
      child.stdin.end([
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        "",
      ].join("\n"));
    });
    const initialize = responses.find((response) => response.id === 1)?.result;
    const tools = responses.find((response) => response.id === 2)?.result?.tools;
    if (initialize?.serverInfo?.name !== "cata-browser"
      || !Array.isArray(tools)
      || tools.map((tool) => tool.name).join(",") !== "js,js_reset") {
      throw new Error("Browser MCP handshake is invalid");
    }
    await waitForExit(child, 15_000);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

async function verifyLocalBackend(catalystRoot, active, managedRuntime, desktopExecutable) {
  const localBackend = contained(catalystRoot, active.core, "Local Backend");
  const agentRuntime = contained(catalystRoot, active.appServer, "Agent Runtime");
  const privateSkills = contained(catalystRoot, active.privateSkillsRelease, "Private Skills");
  const browserMcp = installedBrowserMcp(catalystRoot);
  await Promise.all([
    regularFile(localBackend, "Local Backend"),
    regularFile(agentRuntime, "Agent Runtime"),
    regularFile(browserMcp, "Browser MCP"),
  ]);
  const temporary = await mkdtemp(path.join(os.tmpdir(), "catalyst-install-local-backend-"));
  let child;
  try {
    const codexHome = path.join(temporary, "agent-home");
    const selected = path.join(temporary, "selected-channel");
    const pptPro = path.join(temporary, "ppt-pro-d");
    const transferStation = path.join(temporary, "transfer-station-v1");
    await Promise.all([
      mkdir(codexHome, { recursive: true }),
      mkdir(selected, { recursive: true }),
      mkdir(pptPro, { recursive: true }),
      mkdir(transferStation, { recursive: true }),
    ]);
    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      CATALYST_NODE_PATH: desktopExecutable,
      ELECTRON_RUN_AS_NODE: "1",
      CATALYST_BROWSER_MCP_PATH: browserMcp,
      CATALYST_BROWSER_MCP_URL: "http://127.0.0.1:9",
      CATALYST_BROWSER_MCP_TOKEN: "release-smoke-token",
      CATALYST_PYTHON_PATH: managedRuntime.python,
      CATALYST_POWERSHELL_PATH: managedRuntime.powershell,
      CATALYST_BROWSER_TOOL_URL: "http://127.0.0.1:9",
      CATALYST_BROWSER_TOOL_TOKEN: "release-smoke-token",
      CATALYST_FUNASR_BIN: contained(catalystRoot, active.funasrBinary, "FunASR binary"),
      CATALYST_FUNASR_CONFIG: contained(catalystRoot, active.funasrConfig, "FunASR config"),
      PATH: [
        path.dirname(managedRuntime.powershell),
        path.dirname(managedRuntime.python),
        process.env.PATH,
      ].filter(Boolean).join(path.delimiter),
    };
    for (const name of [
      "CATALYST_RELEASE_TOKEN",
      "CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64",
      "GITHUB_TOKEN",
      "GH_TOKEN",
    ]) delete env[name];
    child = spawn(localBackend, [
      "serve", "--app-server", agentRuntime,
      "--private-skills-release", privateSkills,
      "--settings-file", path.join(temporary, "settings-v1.json"),
      "--selected-channel-dir", selected,
      "--conversation-workspace-root", path.join(temporary, "cw"),
      "--ppt-pro-dir", pptPro,
      "--selected-channel-server-url", "https://hz.wisetokenai.com/wechat-hub",
      "--selected-channel-rss-server-url", "https://hz.wisetokenai.com/rss-hub-green",
      "--transfer-station-dir", transferStation,
      "--origin", "null", "--shutdown-on-stdin-eof",
    ], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    await readBootstrap(child);
    child.stdin.end();
    await waitForExit(child, 15_000);
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await rm(temporary, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
  }
}

async function main() {
  const index = process.argv.indexOf("--catalyst-root");
  if (index < 0 || !process.argv[index + 1]) throw new Error("--catalyst-root is required");
  const catalystRoot = path.resolve(process.argv[index + 1]);
  const desktopExecutable = path.join(path.dirname(path.dirname(catalystRoot)), "Cata.exe");
  const active = JSON.parse(await readFile(path.join(catalystRoot, "active.json"), "utf8"));
  if (active?.schemaVersion !== 4 || active.platform !== "windows-x64"
    || typeof active.bundled?.paths?.core !== "string"
    || typeof active.bundled?.paths?.appServer !== "string"
    || typeof active.bundled?.paths?.privateSkillsRelease !== "string") {
    throw new Error("installed Catalyst vendor identity is invalid");
  }
  const selected = {
    core: active.bundled.paths.core,
    appServer: active.bundled.paths.appServer,
    privateSkillsRelease: active.bundled.paths.privateSkillsRelease,
    funasrBinary: "funasr/bin/catalyst-funasr.exe",
    funasrConfig: "funasr/config.json",
  };
  const managedRuntime = await verifyManagedRuntime(catalystRoot, selected, desktopExecutable);
  await verifyFunAsr(catalystRoot, selected);
  await verifyBrowserMcp(catalystRoot, desktopExecutable);
  await verifyLocalBackend(catalystRoot, selected, managedRuntime, desktopExecutable);
  process.stdout.write("Installed managed Runtime, Electron Node host, FunASR, and Local Backend verified.\n");
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
