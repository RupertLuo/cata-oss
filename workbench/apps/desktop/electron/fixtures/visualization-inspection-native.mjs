import { app, BrowserWindow, session, protocol } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  createInlineVisualizationHost,
  INLINE_VIS_SCHEME,
} from "../inline-visualizations.mjs";
import { createVisualizationInspector } from "../visualization-inspection.mjs";
import { handleVisualizationMcpRequest } from "../visualization-mcp.mjs";
import { startBrowserToolServer } from "../browser-tool-server.mjs";
protocol.registerSchemesAsPrivileged([
  {
    scheme: INLINE_VIS_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: false },
  },
]);
const output = new URL(
  "../../../../target/visualization-inspection/",
  import.meta.url,
);
app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(async () => {
    await mkdir(output, { recursive: true });
    const sentinel = new BrowserWindow({ show: true, width: 400, height: 240 });
    await sentinel.loadURL(
      "data:text/html,<h1>Cata inspection regression</h1>",
    );
    const host = createInlineVisualizationHost({ app, session });
    const inspect = createVisualizationInspector({
      BrowserWindow,
      inlineVisualizations: host,
      show: true,
    });
    const server = await startBrowserToolServer({
      dispatch: async () => {},
      dispatchVisualizationInspect: inspect,
      dispatchArtifactCapability: async () => ({
        completedArtifactCaptureV1: true,
      }),
    });
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:16px;background:var(--cata-bg);color:var(--cata-text);font:16px sans-serif}svg{width:100%;height:150px}button{padding:10px}#detail{padding:8px}</style><h2>股价交互检查（合成数据）</h2><svg role="img"><path d="M10 120L100 70L200 90L290 30" fill="none" stroke="teal" stroke-width="3"/></svg><button id="basis">切换复权</button><div id="detail">不复权 100</div><script>document.querySelector('#basis').onclick=()=>document.querySelector('#detail').textContent='前复权 98';</script>`;
    try {
      for (const [width, theme] of [
        [360, "light"],
        [760, "dark"],
      ]) {
        const result = await handleVisualizationMcpRequest(
          {
            method: "tools/call",
            params: {
              name: "inspect",
              arguments: {
                html,
                width,
                theme,
                actions: [{ kind: "click", selector: "#basis" }],
              },
            },
          },
          server,
        );
        const report = JSON.parse(result.content[0].text);
        assert.equal(report.states[0].width, width);
        assert.equal(report.states[0].theme, theme);
        assert.equal(report.actionResults[0].completed, true);
        assert.match(report.states[0].text, /不复权 100/);
        assert.match(report.states[1].text, /前复权 98/);
        assert.deepEqual(report.errors, []);
        await writeFile(
          new URL(`${width}-${theme}.png`, output),
          Buffer.from(result.content[1].data, "base64"),
        );
        await writeFile(
          new URL(`${width}-${theme}.json`, output),
          JSON.stringify(report, null, 2),
        );
        console.log("PASS", width, theme);
      }
      const controls = await inspect({
        html: `<input id="entry"><select id="pick"><option>A</option><option>B</option></select><div id="hover" style="width:100px;height:60px">hover</div><p id="state">idle</p><script>document.querySelector('#hover').onmousemove=()=>document.querySelector('#state').textContent='hovered';</script>`,
        actions: [
          { kind: "fill", selector: "#entry", value: "值" },
          { kind: "select", selector: "#pick", value: "B" },
          { kind: "hover", selector: "#hover" },
        ],
      });
      const controlReport = JSON.parse(controls.content[0].text);
      assert.equal(controlReport.states[3].controls[0].value, "值");
      assert.equal(controlReport.states[3].controls[1].value, "B");
      assert.match(controlReport.states[3].text, /hovered/);
      const broken = JSON.parse(
        (
          await inspect({
            html: "<button>one</button><button>two</button>",
            actions: [{ kind: "click", selector: "button" }],
          })
        ).content[0].text,
      );
      assert.equal(broken.actionResults[0].completed, false);
      const isolation = JSON.parse(
        (
          await inspect({
            html: `<p id="result"></p><script>document.querySelector('#result').textContent=typeof require+','+typeof process;fetch('https://example.invalid').then(()=>document.querySelector('#result').textContent+=' network-allowed').catch(()=>document.querySelector('#result').textContent+=' network-blocked');</script>`,
          })
        ).content[0].text,
      );
      assert.match(
        isolation.states[0].text,
        /undefined,undefined network-blocked/,
      );
      const errorReport = JSON.parse((await inspect({html:'<script>console.error("intentional fixture error")</script>'})).content[0].text);
    assert.ok(errorReport.errors.some(message=>message.includes('intentional fixture error')));
    const start = Date.now();
      await assert.rejects(
        inspect({ html: "<script>while(true){}</script>" }),
        /timed out|stopped/,
      );
      assert.ok(Date.now() - start < 10000);
      assert.equal(sentinel.isDestroyed(), false);
      assert.equal(await sentinel.webContents.executeJavaScript("1+1"), 2);
      const recovery = await inspect({ html: "<p>recovered</p>" });
      assert.match(recovery.content[0].text, /recovered/);
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      await writeFile(
        new URL("native-result.json", output),
        JSON.stringify({
          passed: true,
          checks: [
            "360-light",
            "760-dark",
            "click",
            "fill",
            "select",
            "hover",
            "ambiguous-selector",
            "network-and-node-denied",
            "runaway-reclaimed",
            "main-responsive",
            "subsequent-inspection",
            "no-preview-window-leak",
          ],
        }),
      );
      console.log("PASS interaction, isolation, timeout and recovery");
    } finally {
      await server.stop();
      host.dispose();
      sentinel.destroy();
      app.quit();
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
