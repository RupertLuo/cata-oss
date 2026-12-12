import { app, BrowserView, BrowserWindow, ipcMain, session } from "electron";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createBrowserHost } from "../../electron/browser/browser-host.mjs";
import { createBrowserUseHost } from "../../electron/browser/browser-use-host.mjs";
app.setPath(
  "userData",
  mkdtempSync(path.join(tmpdir(), "cata-browser-repl-smoke-")),
);
app.whenReady().then(async () => {
  const server = createServer((_, res) =>
    res.end(
      '<html><head><title>Fixture</title></head><body><button onclick="this.textContent=\'Done\'">Push</button><input aria-label="Name"><a href="/redirect">Redirect</a></body></html>',
    ),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const activities = [];
  const host = createBrowserHost({
    BrowserViewClass: BrowserView,
    BrowserWindowClass: BrowserWindow,
    electronSession: session.fromPartition("repl-smoke"),
    notify: (activity) => activities.push(activity),
  });
  const repl = createBrowserUseHost({ host, BrowserWindow, ipcMain, session });
  const run = (code, thread = "a") =>
    repl.dispatch({
      session: `catalyst-agent-browser:${thread}`,
      action: "browser-use-js",
      code,
    });
  try {
    let result = await run(
      `var tab = await browser.tabs.new(); await tab.goto('http://127.0.0.1:${server.address().port}'); await tab.playwright.getByRole('textbox',{name:'Name'}).fill('Cata'); nodeRepl.write(await tab.playwright.getByRole('textbox').inputValue());`,
    );
    console.log("FILL", JSON.stringify(result));
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0].text, "Cata");
    assert.ok(activities.some((activity) => (
      activity.action === "navigate" && activity.source === "agent"
    )));
    activities.length = 0;
    result = await run(
      `await tab.playwright.getByRole('link',{name:'Redirect'}).click();`,
    );
    assert.equal(result.isError, undefined);
    assert.ok(activities.some((activity) => (
      activity.action === "navigate" && activity.source === "page"
    )));
    assert.equal(activities.some((activity) => activity.source === "agent"), false);
    console.log(
      "STATE",
      await run(
        `nodeRepl.write(await tab.playwright.evaluate(() => ({visibility:document.visibilityState,width:innerWidth,height:innerHeight})));`,
      ),
    );
    result = await run(
      `await tab.playwright.getByRole('button',{name:'Push'}).click(); nodeRepl.write(await tab.playwright.domSnapshot());`,
    );
    console.log("CLICK", JSON.stringify(result));
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /Done/);
    result = await run(
      `nodeRepl.write(await tab.playwright.evaluate(() => document.title));`,
    );
    console.log("READ", JSON.stringify(result));
    assert.equal(result.content[0].text, "Fixture");
    result = await run(
      `await tab.playwright.evaluate(() => document.body.innerHTML = 'bad');`,
    );
    assert.equal(result.isError, true);
    result = await run(
      `var second = await browser.tabs.new(); nodeRepl.write(await browser.tabs.list());`,
    );
    console.log("TABS", JSON.stringify(result));
    const tabs = JSON.parse(result.content[0].text);
    assert.equal(tabs.length, 2);
    assert.equal(host.status("catalyst-agent-browser:a").page, tabs[1].id);
    result = await run(
      `await tab.goto('http://127.0.0.1:${server.address().port}'); nodeRepl.write(await tab.url());`,
    );
    assert.equal(result.isError, undefined);
    assert.equal(host.status("catalyst-agent-browser:a").page, tabs[0].id);
    result = await run(`nodeRepl.write(await browser.tabs.list());`, "b");
    assert.equal(result.content[0].text, "[]");
    result = await run(`await nodeRepl.emitImage(await tab.screenshot());`);
    console.log(
      "IMAGE",
      result.isError,
      result.content.map((x) => ({
        type: x.type,
        size: x.data?.length,
        text: x.text,
      })),
    );
    assert.equal(result.content[0].type, "image");
    writeFileSync(
      path.join(app.getPath("userData"), "screenshot.png"),
      Buffer.from(result.content[0].data, "base64"),
    );
    console.log(
      "SCREENSHOT",
      path.join(app.getPath("userData"), "screenshot.png"),
    );
    result = await run(
      `var nodes = await tab.dom_cua.get_visible_dom(); nodeRepl.write(nodes); await tab.dom_cua.click({node_id:nodes.nodes.find(n=>n.tag==='input').node_id}); await tab.cua.keypress({keys:['META','A']}); await tab.cua.type({text:'Updated'}); nodeRepl.write(await tab.playwright.getByRole('textbox').inputValue());`,
    );
    console.log("DOM CUA", JSON.stringify(result));
    assert.equal(result.isError, undefined);
    assert.equal(result.content.at(-1).text, "Updated");
    await repl.dispatch({
      session: "catalyst-agent-browser:a",
      action: "browser-use-reset",
    });
    result = await run(
      `nodeRepl.write(typeof tab); nodeRepl.write(await browser.tabs.list());`,
    );
    console.log("RESET", JSON.stringify(result));
    assert.equal(result.content[0].text, "undefined");
    assert.equal(JSON.parse(result.content[1].text).length, 2);
    await host.tabs({ session: "catalyst-agent-browser:a", op: "new" });
    result = await run(
      "var uiTabs = await browser.tabs.list(); var uiTab = await browser.tabs.get(uiTabs.at(-1).id); nodeRepl.write(await uiTab.title());",
    );
    assert.equal(result.isError, undefined);
    const firstId = host.pagesForRoot("catalyst-agent-browser:a")[0].pageId;
    result = await run(
      `await browser.tabs.get(${JSON.stringify(firstId)});`,
      "b",
    );
    assert.equal(result.isError, true);
    result = await run(
      "nodeRepl.write(typeof process); nodeRepl.write(typeof require);",
    );
    assert.deepEqual(
      result.content.map((entry) => entry.text),
      ["undefined", "undefined"],
    );
    console.log(
      "PASS browser REPL: persistence, locators, read-only evaluate, two tabs, task isolation, screenshot, reset",
    );
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    await repl.stop();
    host.stop();
    server.close();
    app.exit(process.exitCode || 0);
  }
});
