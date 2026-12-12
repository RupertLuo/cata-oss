import { app, BrowserWindow, session, protocol } from "electron";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import {
  createInlineVisualizationHost,
  INLINE_VIS_SCHEME,
} from "../../apps/desktop/electron/inline-visualizations.mjs";
import { installGuestWebviewPolicy } from "../../apps/desktop/electron/guest-webview-policy.mjs";
const output = path.resolve(
  process.argv[2] || "apps/desktop/test-results/finance-components",
);
mkdirSync(output, { recursive: true });
const source = readFileSync(
  new URL("../../apps/desktop/electron/main.mjs", import.meta.url),
  "utf8",
);
const policy = source.match(/const PRODUCTION_CSP = \[([\s\S]*?)\].join/)[1];
const csp = JSON.parse("[" + policy.replace(/,\s*$/, "") + "]").join("; ");
app.disableHardwareAcceleration();
app.setPath("userData", mkdtempSync(path.join(tmpdir(), "cata-vis-qa-")));
protocol.registerSchemesAsPrivileged([
  { scheme: INLINE_VIS_SCHEME, privileges: { standard: true, secure: true } },
]);
void (async () => {
  await app.whenReady();
  console.log("ready");
  let host, win;
  app.on("window-all-closed", () => {});
  setTimeout(() => {
    console.error("smoke watchdog timeout");
    app.exit(2);
  }, 25000).unref();
  try {
    const html = `<!doctype html><html><meta charset="utf-8"><style>body{font:14px system-ui;margin:24px;color:#292929;background:white}h2{font-size:18px;font-weight:600}button{border:1px solid #ddd;background:white;padding:6px 12px;border-radius:6px}table{width:100%;border-collapse:collapse}td,th{padding:10px 4px;text-align:left;border-bottom:1px solid #eee}.bar{height:22px;background:#679ba3;margin:16px 0;border-radius:3px}small{color:#777}</style><h2>营收与利润</h2><small>示例数据 · 单位：亿元 · 合并口径</small><p><button id="switch">查看底表</button></p><div id="chart"><div class="bar" style="width:55%"></div><div class="bar" style="width:72%"></div><div class="bar" style="width:85%"></div></div><table id="table" hidden><tr><th>期间</th><th>营收</th><th>利润</th></tr><tr><td>2023</td><td>100</td><td>12</td></tr><tr><td>2024</td><td>132</td><td>—</td></tr><tr><td>2025</td><td>156</td><td>19</td></tr></table><p><small>图表与底表共用数据；缺失利润保留为缺失。</small></p><script>document.querySelector('#switch').onclick=()=>{document.querySelector('#table').hidden=false;document.querySelector('#chart').hidden=true};window.probe=Promise.allSettled([fetch('https://example.com/leak'),fetch('file:///etc/passwd')]).then(r=>r.map(x=>x.status));</script></html>`;
    const bytes = Buffer.from(html),
      digest = createHash("sha256").update(bytes).digest("hex");
    host = createInlineVisualizationHost({
      session,
      app,
      requestLocalBackend: async (req) => ({
        status: 200,
        body: Buffer.from(
          JSON.stringify(
            req.path === "/v1/artifacts"
              ? {
                  data: [
                    {
                      id: "artifact-1",
                      name: "chart.html",
                      sourceRelativePath: "chart.html",
                      digest,
                      size: bytes.length,
                      completionStatus: "complete",
                      provenance: { threadId: "thread-1" },
                    },
                  ],
                }
              : {
                  artifactId: "artifact-1",
                  digest,
                  contentBase64: bytes.toString("base64"),
                },
          ),
        ).toString("base64"),
      }),
    });
    console.log("window-create");
    win = new BrowserWindow({
      show: false,
      width: 920,
      height: 660,
      webPreferences: {
        webviewTag: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    installGuestWebviewPolicy({
      embedder: win.webContents,
      rules: [host.bind(win.webContents)],
    });
    console.log("window-load");
    await win.loadURL(
      "data:text/html," +
        encodeURIComponent(
          `<meta http-equiv="Content-Security-Policy" content="${csp}"><body style="margin:0;background:white"></body>`,
        ),
    );
    win.showInactive();
    console.log("host-open");
    const frame = await host.open(win.webContents, {
      threadId: "thread-1",
      reference: {
        version: 1,
        path: "chart.html",
        digest,
        title: "营收与利润",
      },
    });
    const attached = new Promise((resolve) =>
      win.webContents.once("did-attach-webview", (_event, guest) =>
        resolve(guest),
      ),
    );
    await win.webContents.executeJavaScript(
      `var v=document.createElement('webview');v.setAttribute('partition',${JSON.stringify(frame.partition)});v.setAttribute('src',${JSON.stringify(frame.url)});v.style='width:100%;height:620px;display:flex';document.body.appendChild(v);`,
    );
    console.log("guest-attaching");
    const guest = await attached;
    console.log("guest-attached");
    await new Promise((resolve, reject) => {
      guest.once("did-finish-load", resolve);
      guest.once("did-fail-load", (_e, code, msg) =>
        reject(Error(code + ":" + msg)),
      );
      setTimeout(() => reject(Error("guest load timeout")), 10000).unref();
    });
    console.log("guest-loaded");
    assert.equal(await guest.executeJavaScript("typeof require"), "undefined");
    assert.equal(
      await guest.executeJavaScript("typeof window.catalystDesktop"),
      "undefined",
    );
    assert.equal(
      await guest.executeJavaScript(
        "typeof window.cataVisualization.proposeFollowup",
      ),
      "function",
    );
    host.theme(win.webContents, frame.id, "dark");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      await guest.executeJavaScript(
        "document.documentElement.dataset.cataTheme",
      ),
      "dark",
    );
    host.theme(win.webContents, frame.id, "light");
    assert.deepEqual(await guest.executeJavaScript("window.probe"), [
      "rejected",
      "rejected",
    ]);
    await guest.executeJavaScript("document.querySelector('#switch').click()");
    assert.equal(
      await guest.executeJavaScript("document.querySelector('#table').hidden"),
      false,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(
      path.join(output, "inline-vis-electron.png"),
      (await win.webContents.capturePage()).toPNG(),
    );
    void guest.executeJavaScript("while(true){}").catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 13000));
    assert.equal(await win.webContents.executeJavaScript("1+1"), 2);
    assert(
      guest.isDestroyed() || guest.isCrashed(),
      "Runaway guest was not terminated",
    );
    writeFileSync(
      path.join(output, "inline-vis-electron-result.json"),
      JSON.stringify({
        passed: true,
        networkBlocked: true,
        isolated: true,
        theme: true,
        runawayTerminated: true,
        mainResponsive: true,
      }),
    );
    console.log(
      "PASS real Electron: isolated guest, network/file blocked, local interaction, screenshot, runaway termination, responsive main",
    );
    host.dispose();
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    host?.dispose();
    win?.destroy();
    app.exit(1);
  }
})();
