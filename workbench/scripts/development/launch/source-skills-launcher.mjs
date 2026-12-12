import { spawn } from "node:child_process";

const TERMINATION_TIMEOUT_MS = 3000;
const READINESS_TIMEOUT_MS = 30000;

function configuredDevelopmentOrigin(environment) {
  const origin = new URL(
    environment.CATALYST_DEV_ORIGIN || "http://127.0.0.1:1420",
  );
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port) {
    throw new Error("CATALYST_DEV_ORIGIN must use an explicit 127.0.0.1 HTTP port");
  }
  return origin;
}

function pnpmInvocation(args, environment, platform) {
  const pnpmCli = environment.npm_execpath?.trim();
  if (pnpmCli) {
    return { command: process.execPath, args: [pnpmCli, ...args], shell: false };
  }
  return {
    command: platform === "win32" ? "pnpm.cmd" : "pnpm",
    args,
    shell: platform === "win32",
  };
}

function terminateProcessTree(child, { platform, spawnImpl }) {
  if (!child || !child.pid) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        if (platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
      finish();
    }, TERMINATION_TIMEOUT_MS);
    timer.unref?.();
    child.once("close", finish);

    if (platform === "win32") {
      const killer = spawnImpl(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        { shell: false, stdio: "ignore", windowsHide: true },
      );
      killer.once("error", () => child.kill("SIGKILL"));
      killer.once("close", (code) => {
        if (code !== 0) child.kill("SIGKILL");
      });
      return;
    }
    try {
      process.kill(-child.pid, "SIGINT");
    } catch (error) {
      if (error.code !== "ESRCH") child.kill("SIGINT");
      else finish();
    }
  });
}

export function launchSourceSkillsDesktop({
  cwd,
  env,
  platform = process.platform,
  spawnImpl = spawn,
  terminateImpl = (child) => terminateProcessTree(child, { platform, spawnImpl: spawn }),
  readinessTimeoutMs = READINESS_TIMEOUT_MS,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const developmentOrigin = configuredDevelopmentOrigin(env);
  const readyPattern = new RegExp(
    `Local:\\s+${developmentOrigin.origin.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/`,
    "u",
  );
  const viteInvocation = pnpmInvocation(
    [
      "--dir", "apps/desktop", "exec", "vite", "--host", "127.0.0.1", "--port",
      developmentOrigin.port, "--strictPort",
    ],
    env,
    platform,
  );
  const vite = spawnImpl(viteInvocation.command, viteInvocation.args, {
    cwd,
    env,
    detached: platform !== "win32",
    shell: viteInvocation.shell,
    stdio: ["inherit", "pipe", "pipe"],
    windowsHide: true,
  });
  let electron = null;
  let readyOutput = "";
  let finishing = false;
  let readinessTimer = null;

  return new Promise((resolve, reject) => {
    const finish = async (error, code = 0) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(readinessTimer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await Promise.all([terminateImpl(electron), terminateImpl(vite)]);
      if (error) reject(error);
      else resolve(code);
    };
    const onSignal = () => void finish(null, 130);

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    readinessTimer = setTimeout(() => {
      void finish(new Error("Vite did not report the standard origin before the readiness timeout"));
    }, readinessTimeoutMs);
    readinessTimer.unref?.();
    vite.once("error", () => void finish(new Error("Vite process failed to start")));
    vite.stderr.on("data", (chunk) => stderr.write(chunk));
    vite.stdout.on("data", (chunk) => {
      stdout.write(chunk);
      readyOutput = `${readyOutput}${chunk}`.slice(-4096);
      if (electron || !readyPattern.test(readyOutput.replace(/\x1b\[[0-9;]*m/gu, ""))) return;
      clearTimeout(readinessTimer);
      const invocation = pnpmInvocation(
        ["--dir", "apps/desktop", "exec", "electron", ".", "--remote-debugging-port=9333"],
        env,
        platform,
      );
      electron = spawnImpl(invocation.command, invocation.args, {
        cwd,
        env,
        detached: platform !== "win32",
        shell: invocation.shell,
        stdio: "inherit",
        windowsHide: true,
      });
      electron.once("error", () => void finish(new Error("Electron process failed to start")));
      electron.once("exit", (code, signal) => {
        if (signal) void finish(new Error(`Electron exited from signal ${signal}`));
        else void finish(null, code ?? 1);
      });
    });
    vite.once("exit", (code, signal) => {
      if (finishing) return;
      if (!electron) {
        void finish(new Error(
          signal
            ? `Vite exited from signal ${signal} before readiness`
            : `Vite exited with code ${code ?? 1} before readiness`,
        ));
      } else {
        void finish(new Error("Vite exited while Electron was running"));
      }
    });
  });
}
