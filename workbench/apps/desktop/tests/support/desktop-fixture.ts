import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  chromium,
  expect,
  test as base,
  type Browser,
  type Page,
} from "@playwright/test";

import { workbenchRendererKind } from "../../src/test/workbench-renderer-url";
import { LocalBackendTestClient } from "./local-backend-test-client";

interface DesktopFixtures {
  localBackend: LocalBackendTestClient;
  mockProductAccount: MockProductAccountController;
  workspace: string;
}

type MockProductAccountState = "signedOut" | "activeA" | "activeB" | "expired" | "revoked"
  | "switching" | "degraded" | "serviceRecovery";

export class MockProductAccountController {
  constructor(private readonly dataRoot: string, private readonly enabled: boolean) {}

  transition(state: MockProductAccountState): Promise<void> {
    if (!this.enabled) throw new Error("Mock Product Account is not enabled for this E2E worker.");
    return sendMockProductAccountControl(this.dataRoot, state);
  }
}

interface DesktopSession {
  browser: Browser;
  page: Page;
  process: ChildProcess;
  root: string;
  workspace: string;
  mockProductAccountEnabled: boolean;
  dataRootNonce: string;
}

interface DesktopWorkerFixtures {
  desktop: DesktopSession;
}

const STARTUP_TIMEOUT_MS = 120_000;
const PROCESS_EXIT_TIMEOUT_MS = 10_000;
const DIAGNOSTIC_LIMIT = 64 * 1024;

export const test = base.extend<DesktopFixtures, DesktopWorkerFixtures>({
  desktop: [async ({}, use) => {
    const session = await launchDesktop();
    try {
      await use(session);
    } finally {
      await closeDesktop(session);
    }
  }, { scope: "worker" }],
  page: async ({ desktop }, use) => use(desktop.page),
  localBackend: async ({ page }, use) => use(new LocalBackendTestClient(page)),
  mockProductAccount: async ({ desktop }, use) => use(new MockProductAccountController(
    join(desktop.root, "data"),
    desktop.mockProductAccountEnabled,
  )),
  workspace: async ({ desktop }, use) => use(desktop.workspace),
});

export { expect };

async function launchDesktop(): Promise<DesktopSession> {
  const requestedAuthority = process.env.CATALYST_E2E_PRODUCT_ACCOUNT?.trim() || "live";
  if (!["live", "mock"].includes(requestedAuthority)) {
    throw new Error("CATALYST_E2E_PRODUCT_ACCOUNT must be live or mock");
  }
  const mockProductAccountEnabled = requestedAuthority === "mock";
  const skipProductLogin = process.env.CATALYST_E2E_SKIP_PRODUCT_LOGIN === "1";
  const accountCredentials = skipProductLogin || mockProductAccountEnabled
    ? null
    : {
        email: requiredEnvironment("CATALYST_TEST_ACCOUNT_EMAIL"),
        password: requiredEnvironment("CATALYST_TEST_ACCOUNT_PASSWORD"),
      };
  await assertPortFree(1420);
  await assertPortFree(9333);

  const root = await realpath(await mkdtemp(join(tmpdir(), "catalyst-desktop-e2e-")));
  const dataRoot = join(root, "data");
  const workspace = join(root, "workspace");
  await mkdir(dataRoot, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const dataRootNonce = randomUUID();
  await writeFile(join(dataRoot, ".catalyst-e2e-temporary-root.json"), `${JSON.stringify({
    schemaVersion: 1,
    purpose: "catalyst-e2e-temporary-data-root",
    nonce: dataRootNonce,
  })}\n`, { flag: "wx", mode: 0o600 });

  const packagedExecutable = process.env.CATALYST_E2E_APP_EXECUTABLE?.trim() || null;
  if (packagedExecutable && !isAbsolute(packagedExecutable)) {
    throw new Error("CATALYST_E2E_APP_EXECUTABLE must be an absolute path");
  }
  const command = packagedExecutable ?? (process.platform === "win32"
    ? (process.env.ComSpec ?? "cmd.exe")
    : "pnpm");
  const args = packagedExecutable
    ? ["--remote-debugging-port=9333"]
    : process.platform === "win32"
      ? ["/d", "/s", "/c", "pnpm run electron"]
      : ["run", "electron"];
  const childEnvironment = { ...process.env };
  delete childEnvironment.CATALYST_TEST_ACCOUNT_EMAIL;
  delete childEnvironment.CATALYST_TEST_ACCOUNT_PASSWORD;
  delete childEnvironment.CATALYST_E2E_ACCOUNT_EMAIL;
  delete childEnvironment.CATALYST_E2E_ACCOUNT_PASSWORD;
  delete childEnvironment.CATALYST_PRODUCT_SESSION_FILE;
  delete childEnvironment.CATALYST_E2E_APP_EXECUTABLE;
  delete childEnvironment.CATALYST_E2E_SKIP_PRODUCT_LOGIN;
  delete childEnvironment.CATALYST_E2E_PRODUCT_ACCOUNT;
  delete childEnvironment.CATALYST_PRODUCT_ACCOUNT_AUTHORITY;
  delete childEnvironment.CATALYST_E2E_DATA_ROOT_NONCE;
  delete childEnvironment.CATALYST_RELEASE_TOKEN;
  delete childEnvironment.GH_TOKEN;
  delete childEnvironment.GITHUB_TOKEN;
  delete childEnvironment.CATALYST_ELECTRON_DEVELOPMENT;
  const child = spawn(command, args, {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...childEnvironment,
      CATALYST_DATA_ROOT: dataRoot,
      CATALYST_REMOTE_DEBUG_PORT: "9333",
      CATALYST_RUN_PROFILE: "e2e",
      CATALYST_E2E_DATA_ROOT_NONCE: dataRootNonce,
      ...(mockProductAccountEnabled ? { CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "mock" } : {}),
      CATALYST_TEST_CWD: workspace,
    },
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let diagnostics = "";
  const capture = (label: string, chunk: Buffer) => {
    diagnostics = `${diagnostics}${label}${chunk.toString("utf8")}`
      .slice(-DIAGNOSTIC_LIMIT);
  };
  child.stdout?.on("data", (chunk: Buffer) => capture("[stdout] ", chunk));
  child.stderr?.on("data", (chunk: Buffer) => capture("[stderr] ", chunk));

  let browser: Browser | null = null;
  try {
    browser = await connectOverCdp(child, () => diagnostics);
    const page = await findWorkbenchPage(
      browser,
      child,
      () => diagnostics,
      packagedExecutable ? "packaged" : "dev",
    );
    page.on("console", (message) => {
      if (message.type() === "error") capture("[renderer-console] ", Buffer.from(`${message.text()}\n`));
    });
    page.on("pageerror", (error) => {
      capture("[renderer-pageerror] ", Buffer.from(`${error.stack ?? error.message}\n`));
    });
    await expect(page.getByRole("application", { name: "Cata" }))
      .toBeVisible({ timeout: 30_000 });
    await page.evaluate(async () => window.catalystDesktop.startLocalBackend());
    if (accountCredentials) await ensureAuthenticated(page, accountCredentials);
    return {
      browser,
      page,
      process: child,
      root,
      workspace,
      mockProductAccountEnabled,
      dataRootNonce,
    };
  } catch (error) {
    await browser?.close().catch(() => {});
    await terminateProcessTree(child);
    let cleanupFailure: unknown = null;
    try {
      await removeTemporaryRoot(root, dataRootNonce);
    } catch (cleanupError) {
      cleanupFailure = cleanupError;
    }
    const detail = diagnostics.trim();
    throw new Error(
      `desktop fixture failed to start${detail ? `\n${detail}` : ""}`,
      {
        cause: cleanupFailure === null
          ? error
          : new AggregateError(
              [error, cleanupFailure],
              "Desktop startup failed and its verified temporary root could not be removed.",
            ),
      },
    );
  }
}

function sendMockProductAccountControl(
  dataRoot: string,
  state: MockProductAccountState,
): Promise<void> {
  const descriptorPath = join(dataRoot, ".catalyst-mock-product-account-control.json");
  return readFile(descriptorPath, "utf8").then((contents) => new Promise((resolve, reject) => {
    const descriptor = JSON.parse(contents) as {
      address: string;
      port: number;
      token: string;
    };
    if (descriptor.address !== "127.0.0.1"
      || !Number.isSafeInteger(descriptor.port)
      || descriptor.port <= 0
      || descriptor.port > 65_535
      || !/^[0-9a-f-]{36}$/u.test(descriptor.token)) {
      throw new Error("Mock Product Account controller descriptor is invalid.");
    }
    const socket = createConnection({ host: descriptor.address, port: descriptor.port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ token: descriptor.token, state })}\n`));
    socket.on("data", (chunk) => { response += chunk; });
    socket.on("error", () => reject(new Error("Mock Product Account controller is unavailable.")));
    socket.on("end", () => {
      try {
        if (JSON.parse(response)?.ok === true) resolve();
        else reject(new Error("Mock Product Account transition failed."));
      } catch {
        reject(new Error("Mock Product Account controller returned an invalid response."));
      }
    });
  }));
}

async function ensureAuthenticated(
  page: Page,
  credentials: { email: string; password: string },
): Promise<void> {
  const localBackend = new LocalBackendTestClient(page);
  const account = await localBackend.get<{
    authenticated: boolean;
    access: "active" | "inviteRequired" | "signedOut";
  }>("/v1/account/status");
  if (account.authenticated && account.access === "active") return;

  const loggedIn = await localBackend.post<{
    authenticated: boolean;
    access: "active" | "inviteRequired" | "signedOut";
  }>("/v1/account/login", credentials);
  if (!loggedIn.authenticated || loggedIn.access !== "active") {
    throw new Error("dedicated desktop test account is not active");
  }

  await page.evaluate(async () => window.catalystDesktop.shutdownLocalBackend());
  await page.reload();
  await expect(page.getByRole("application", { name: "Cata" }))
    .toBeVisible({ timeout: 30_000 });
  await page.evaluate(async () => window.catalystDesktop.startLocalBackend());
  await expect(page.getByRole("button", { name: "设置" }))
    .toBeVisible({ timeout: 30_000 });
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the desktop test account`);
  return value;
}

async function closeDesktop(session: DesktopSession): Promise<void> {
  await session.browser.close().catch(() => {});
  await terminateProcessTree(session.process);
  await removeTemporaryRoot(session.root, session.dataRootNonce);
}

async function removeTemporaryRoot(root: string, expectedNonce: string): Promise<void> {
  const rootMetadata = await lstat(root);
  const canonicalRoot = await realpath(root);
  const canonicalTemporaryRoot = await realpath(tmpdir());
  const temporaryRelative = relative(canonicalTemporaryRoot, canonicalRoot);
  if (!rootMetadata.isDirectory()
    || rootMetadata.isSymbolicLink()
    || temporaryRelative === ""
    || temporaryRelative === ".."
    || temporaryRelative.startsWith(`..${sep}`)
    || isAbsolute(temporaryRelative)) {
    throw new Error("Refusing to remove an unverified desktop E2E root.");
  }
  const dataRoot = join(root, "data");
  const dataRootMetadata = await lstat(dataRoot);
  if (!dataRootMetadata.isDirectory() || dataRootMetadata.isSymbolicLink()) {
    throw new Error("Refusing to remove an unverified desktop E2E root.");
  }
  const proofPath = join(root, "data", ".catalyst-e2e-temporary-root.json");
  const metadata = await lstat(proofPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 4096) {
    throw new Error("Refusing to remove an unverified desktop E2E root.");
  }
  const proof: unknown = JSON.parse(await readFile(proofPath, "utf8"));
  if (!proof || typeof proof !== "object"
    || Object.keys(proof).length !== 3
    || (proof as { schemaVersion?: unknown }).schemaVersion !== 1
    || (proof as { nonce?: unknown }).nonce !== expectedNonce
    || (proof as { purpose?: unknown }).purpose !== "catalyst-e2e-temporary-data-root") {
    throw new Error("Refusing to remove an unverified desktop E2E root.");
  }
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}

async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error(
      `desktop fixture requires free port 127.0.0.1:${port}`,
    )));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
}

async function connectOverCdp(
  child: ChildProcess,
  diagnostics: () => string,
): Promise<Browser> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    assertChildRunning(child, diagnostics());
    try {
      return await chromium.connectOverCDP("http://127.0.0.1:9333");
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }
  throw new Error("timed out connecting to Electron CDP", { cause: lastError });
}

async function findWorkbenchPage(
  browser: Browser,
  child: ChildProcess,
  diagnostics: () => string,
  expectedKind: "dev" | "packaged",
): Promise<Page> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    assertChildRunning(child, diagnostics());
    const pages = browser.contexts().flatMap((context) => context.pages());
    const page = pages.find((candidate) => workbenchRendererKind(candidate.url()) === expectedKind);
    if (page) return page;
    await delay(100);
  }
  throw new Error("Cata renderer target is unavailable");
}

function assertChildRunning(child: ChildProcess, diagnostics: string): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(
      `desktop process exited during startup (${child.exitCode ?? child.signalCode})${
        diagnostics.trim() ? `\n${diagnostics.trim()}` : ""
      }`,
    );
  }
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", [
        "/pid",
        String(child.pid),
        "/t",
        "/f",
      ], { stdio: "ignore", windowsHide: true });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
  if (await waitForExit(child, PROCESS_EXIT_TIMEOUT_MS)) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await waitForExit(child, PROCESS_EXIT_TIMEOUT_MS);
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
