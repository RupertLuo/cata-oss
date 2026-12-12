import test from "node:test";
import assert from "node:assert/strict";
import { validateInspection } from "./visualization-inspection.mjs";
import { handleVisualizationMcpRequest } from "./visualization-mcp.mjs";
import { startBrowserToolServer } from "./browser-tool-server.mjs";

test("inspection rejects oversized bytes, arbitrary parameters and unbounded actions", () => {
  for (const input of [
    null,
    { html: "a", path: "/secret" },
    { html: "汉".repeat(400000) },
    { html: "a", width: 1 },
    { html: "a", theme: "auto" },
    {
      html: "a",
      actions: Array(13).fill({ kind: "click", selector: "button" }),
    },
    { html: "a", actions: [{ kind: "evaluate", selector: "body" }] },
    { html: "a", actions: [{ kind: "fill", selector: "input" }] },
  ])
    assert.throws(() => validateInspection(input));
  assert.equal(validateInspection({ html: "<p>图表</p>" }).width, 760);
});

test("MCP inspection uses authenticated Electron endpoint and returns native image content", async () => {
  let calls = 0;
  const server = await startBrowserToolServer({
    dispatch: async () => {
      throw Error("wrong route");
    },
    dispatchArtifactCapability: async () => ({
      completedArtifactCaptureV1: false,
    }),
    dispatchVisualizationInspect: async (input) => {
      calls++;
      assert.equal(input.html, "<p>图表</p>");
      return {
        content: [
          { type: "text", text: "observations" },
          { type: "image", mimeType: "image/png", data: "fixture" },
        ],
      };
    },
  });
  try {
    assert.equal(
      (
        await fetch(server.url + "/v1/visualizations/inspect", {
          method: "POST",
          body: "{}",
        })
      ).status,
      401,
    );
    assert.equal(calls, 0);
    const tools = await handleVisualizationMcpRequest(
      { method: "tools/list" },
      server,
    );
    assert.ok(tools.tools.some((t) => t.name === "inspect"));
    const cap = await handleVisualizationMcpRequest(
      { method: "tools/call", params: { name: "capabilities" } },
      server,
    );
    assert.equal(
      JSON.parse(cap.content[0].text).electronVisualizationInspectionV1,
      true,
    );
    const result = await handleVisualizationMcpRequest(
      {
        method: "tools/call",
        params: { name: "inspect", arguments: { html: "<p>图表</p>" } },
      },
      server,
    );
    assert.equal(result.content[1].type, "image");
    assert.equal(calls, 1);
    await assert.rejects(
      handleVisualizationMcpRequest(
        {
          method: "tools/call",
          params: { name: "inspect", arguments: { html: "x" } },
        },
        { url: "https://example.com", token: "x" },
      ),
      /loopback/,
    );
  } finally {
    await server.stop();
  }
});
