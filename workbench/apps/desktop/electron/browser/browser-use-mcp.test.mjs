import assert from "node:assert/strict";
import { test } from "node:test";
import { handleMcpRequest } from "./browser-use-mcp.mjs";

test("MCP binds the session to Runtime metadata, ignoring model-supplied identity", async () => {
  let body;
  const result = await handleMcpRequest(
    {
      method: "tools/call",
      params: {
        name: "js",
        _meta: { threadId: "thread-a" },
        arguments: {
          code: "await browser.tabs.list()",
          session: "victim",
          threadId: "victim",
        },
      },
    },
    {
      url: "http://127.0.0.1:1234",
      token: "test",
      fetchImpl: async (_url, request) => {
        body = JSON.parse(request.body);
        return {
          ok: true,
          json: async () => ({ content: [{ type: "text", text: "done" }] }),
        };
      },
    },
  );
  assert.equal(body.session, "catalyst-agent-browser:thread-a");
  assert.equal(body.action, "browser-use-js");
  assert.equal(result.content[0].text, "done");
});

test("MCP fails closed without host-supplied thread metadata", async () => {
  await assert.rejects(
    handleMcpRequest(
      {
        method: "tools/call",
        params: { name: "js", arguments: { code: "1", threadId: "a" } },
      },
      {},
    ),
    /thread metadata/,
  );
  await assert.rejects(
    handleMcpRequest(
      {
        method: "tools/call",
        params: { name: "js_reset", _meta: { threadId: "a:tab:b" } },
      },
      {},
    ),
    /thread metadata/,
  );
});

test("MCP advertises persistent JS and reset only", async () => {
  const result = await handleMcpRequest({ method: "tools/list" }, {});
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["js", "js_reset"],
  );
});
