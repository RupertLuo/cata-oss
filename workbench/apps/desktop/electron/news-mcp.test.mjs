import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleNewsMcpRequest, normalizeNewsQuery, dispatchNewsQuery } from "./news-mcp.mjs";
import { startBrowserToolServer } from "./browser-tool-server.mjs";

test("news MCP advertises bounded read-only queries and binds identity to Runtime metadata", async () => {
  const tools = await handleNewsMcpRequest({ method: "tools/list" }, {});
  assert.equal(tools.tools[0].annotations.readOnlyHint, true);
  let captured;
  const response = await handleNewsMcpRequest({ method: "tools/call", params: { name: "query", _meta: { threadId: "thread-a" }, arguments: { source: "wechat", fromMs: 100, toMs: 200 } } }, {
    url: "http://127.0.0.1:1234", token: "fixture", fetchImpl: async (url, request) => {
      captured = JSON.parse(request.body); assert.equal(url.pathname, "/v1/news/query");
      return { ok: true, json: async () => ({ content: [{ type: "text", text: "page" }] }) };
    },
  });
  assert.equal(captured.threadId, "thread-a");
  assert.deepEqual(captured.query, { source: "wechat", fromMs: 100, toMs: 200, keyword: "", offset: 0, limit: 50 });
  assert.equal(JSON.parse(response.content[0].text).window.toMs, 200);
  await assert.rejects(handleNewsMcpRequest({ method: "tools/call", params: { name: "query", arguments: { source: "rss", threadId: "victim" } } }, {}), /thread metadata/);
});

test("query rejects forged account/scope and invalid ranges before transport", () => {
  for (const extra of [{ accountId: "victim" }, { threadId: "victim" }, { path: "/db" }, { limit: 101 }, { offset: -1 }, { fromMs: 2 }, { fromMs: 10, toMs: 10 }, { fromMs: 0, toMs: 32 * 86400000 }, { period: "tomorrow" }]) {
    assert.throws(() => normalizeNewsQuery({ source: "wechat", ...extra }));
  }
});

test("today respects local midnight across DST while past24Hours remains a rolling window", () => {
  const script = `import { normalizeNewsQuery } from ${JSON.stringify(new URL("./news-mcp.mjs", import.meta.url).href)};
    const now = new Date('2026-03-08T16:00:00Z');
    process.stdout.write(JSON.stringify([normalizeNewsQuery({source:'rss'},now), normalizeNewsQuery({source:'rss',period:'past24Hours'},now)]));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: "America/New_York" }, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  const [today, rolling] = JSON.parse(child.stdout);
  assert.equal(today.fromMs, Date.parse("2026-03-08T05:00:00Z"));
  assert.equal(rolling.toMs - rolling.fromMs, 86400000);
});

test("managed loopback MCP -> desktop broker forwards query and preserves empty-page pagination", async () => {
  let descriptor;
  const server = await startBrowserToolServer({ dispatch: () => { throw new Error("not browser"); }, dispatchNews: body => dispatchNewsQuery(async request => {
    descriptor = request;
    return { status: 200, body: Buffer.from(JSON.stringify({ source: "rss", items: [], warnings: [], nextOffset: 50 })).toString("base64") };
  }, body) });
  try {
    const denied = await fetch(`${server.url}/v1/news/query`, { method: "POST", body: "{}" });
    assert.equal(denied.status, 401);
    assert.equal(descriptor, undefined);
    const result = await handleNewsMcpRequest({ method: "tools/call", params: { name: "query", _meta: { threadId: "thread-a" }, arguments: { source: "rss", fromMs: 100, toMs: 200 } } }, server);
    assert.equal(descriptor.path, "/v1/desktop/news/query");
    assert.equal(JSON.parse(Buffer.from(descriptor.body, "base64")).threadId, "thread-a");
    assert.equal(JSON.parse(result.content[1].text).nextOffset, 50);
  } finally { await server.stop(); }
});

test("source failures are explicit and private diagnostics never reach the model", async () => {
  const result = await dispatchNewsQuery(async () => ({ status: 503, body: Buffer.from('{"secret":"private"}').toString("base64") }), {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /news_source_unavailable/);
  assert.doesNotMatch(result.content[0].text, /private/);
  const denied = await dispatchNewsQuery(async () => ({ status: 409 }), {});
  assert.match(denied.content[0].text, /news_access_unavailable/);
});

test("the production stdio runner exposes news separately from browser tools", () => {
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map(request => JSON.stringify(request)).join("\n") + "\n";
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./browser/browser-use-mcp.mjs", import.meta.url)), "--news"], {
    input, encoding: "utf8", timeout: 5000,
    env: { ...process.env, CATALYST_BROWSER_MCP_URL: "http://127.0.0.1:1234", CATALYST_BROWSER_MCP_TOKEN: "fixture" },
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.find(r => r.id === 1).result.serverInfo.name, "cata-news");
  assert.deepEqual(replies.find(r => r.id === 2).result.tools.map(t => t.name), ["query"]);
});

test("oversized pages fail explicitly instead of silently losing records", async () => {
  const result = await dispatchNewsQuery(async () => ({
    status: 200,
    body: Buffer.from(JSON.stringify({ items: [{ summary: "x".repeat(1024 * 1024) }], warnings: [] })).toString("base64"),
  }), {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /smaller limit/);
  assert.ok(result.content[0].text.length < 200);
});
