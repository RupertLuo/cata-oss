import test from "node:test";
import assert from "node:assert/strict";
import { startBrowserToolServer } from "./browser-tool-server.mjs";
import {
  dispatchArtifactCaptureCapability,
  handleVisualizationMcpRequest,
} from "./visualization-mcp.mjs";

const request = {
  method: "tools/call",
  params: { name: "capabilities", arguments: {} },
};
const value = (result) => JSON.parse(result.content[0].text);

test("visualization capability follows live Runtime negotiation through the authenticated host", async () => {
  let supported = true;
  let inlineLinks = false;
  const calls = [];
  const server = await startBrowserToolServer({
    dispatch: async () => {
      throw new Error("No browser command is expected");
    },
    dispatchArtifactCapability: () =>
      dispatchArtifactCaptureCapability(async (input) => {
        calls.push(input);
        return {
          status: 200,
          body: Buffer.from(
            JSON.stringify({
              completedArtifactCaptureV1: supported,
              inlineEvidenceLinksV1: inlineLinks,
            }),
          ).toString("base64"),
        };
      }),
  });
  try {
    const denied = await fetch(`${server.url}/v1/artifacts/capability`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(denied.status, 401);
    assert.equal(calls.length, 0);
    const ready = value(await handleVisualizationMcpRequest(request, server));
    assert.equal(ready.version, 1);
    assert.equal(ready.referenceFence, "cata-visualization");
    assert.equal(ready.evidenceFence, "cata-evidence");
    assert.ok(ready.evidenceAnchors.includes("officeText"));
    assert.deepEqual(ready.officeTextEvidence.formats, ["docx", "pptx"]);
    assert.equal(ready.officeTextEvidence.quoteField, "quote");
    assert.equal(ready.officeTextEvidence.maxQuoteCharacters, 2000);
    assert.deepEqual(calls[0], {
      method: "GET",
      path: "/v1/desktop/artifacts/capability",
      headers: [],
    });
    assert.equal(ready.inlineEvidenceLinksV1, undefined);
    inlineLinks = true;
    const linked = value(await handleVisualizationMcpRequest(request, server));
    assert.equal(linked.inlineEvidenceLinksV1, true);
    assert.match(linked.inlineEvidenceLink, /cata-evidence:/);
    supported = false;
    const old = value(await handleVisualizationMcpRequest(request, server));
    assert.equal(old.available, false);
    assert.equal(old.version, undefined);
    assert.equal(old.referenceFence, undefined);
    assert.equal(old.evidenceFence, undefined);
    assert.equal(old.evidenceAnchors, undefined);
    assert.equal(old.officeTextEvidence, undefined);
    assert.match(old.fallback, /Do not emit/);
    const invalid = await fetch(`${server.url}/v1/artifacts/capability`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ arbitraryPath: "/secret" }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(calls.length, 3);
  } finally {
    await server.stop();
  }
});

test("missing, legacy, malformed or unavailable capability never advertises inline support", async () => {
  for (const response of [
    new Response("{}"),
    new Response('{"completedArtifactCaptureV1":"true"}'),
    new Response("bad json"),
    new Response("denied", { status: 404 }),
    new Response("x".repeat(4097)),
  ]) {
    const result = value(
      await handleVisualizationMcpRequest(request, {
        url: "http://127.0.0.1:9876",
        token: "fixture",
        fetchImpl: async () => response,
      }),
    );
    assert.equal(result.available, false);
    assert.equal(result.version, undefined);
  }
  const absent = value(await handleVisualizationMcpRequest(request));
  assert.equal(absent.available, false);
  let calls = 0;
  const unsafe = value(
    await handleVisualizationMcpRequest(request, {
      url: "https://example.invalid",
      token: "fixture",
      fetchImpl: async () => {
        calls++;
      },
    }),
  );
  assert.equal(unsafe.available, false);
  assert.equal(calls, 0);
  for (const response of [
    { status: 503, body: "" },
    {
      status: 200,
      body: Buffer.from('{"completedArtifactCaptureV1":"true"}').toString(
        "base64",
      ),
    },
    {
      status: 200,
      body: Buffer.from("secret malformed diagnostics").toString("base64"),
    },
  ])
    assert.deepEqual(
      await dispatchArtifactCaptureCapability(async () => response),
      { completedArtifactCaptureV1: false },
    );
});

test("calculation evidence reaches the model only after all three real host capability flags", async () => {
  let flags = {};
  const server = await startBrowserToolServer({
    dispatch: async () => { throw new Error("No browser command expected"); },
    dispatchArtifactCapability: () => dispatchArtifactCaptureCapability(async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify(flags)).toString("base64"),
    })),
  });
  try {
    for (let bits = 0; bits < 8; bits++) {
      flags = {
        completedArtifactCaptureV1: Boolean(bits & 1),
        inlineEvidenceLinksV1: Boolean(bits & 2),
        calculationEvidenceV1: Boolean(bits & 4),
      };
      const contract = value(await handleVisualizationMcpRequest(request, server));
      assert.equal(contract.calculationEvidenceV1, bits === 7 ? true : undefined);
      if (bits === 7) {
        assert.equal(contract.calculationEvidence.field, "calculation");
        assert.equal(contract.calculationEvidence.schema.additionalProperties, false);
        assert.deepEqual(contract.calculationEvidence.schema.required, ["version", "inputs", "steps", "result"]);
        assert.ok(contract.calculationEvidence.rules.some(rule => rule.includes("whole-file link alone")));
        assert.equal(contract.calculationEvidence.readerLimits.tableLastRow, 10000);
        assert.equal(contract.calculationEvidence.readerLimits.tableLastColumn, 256);
        assert.equal(contract.calculationEvidence.readerLimits.tableWorkerTimeoutMs, 8000);
        assert.deepEqual(contract.calculationEvidence.readerLimits.tableFormats, ["csv", "tsv", "xlsx", "xlsm"]);
      } else {
        assert.equal(contract.calculationEvidence, undefined);
      }
    }
    for (const unsupported of [undefined, "true", 1]) {
      flags = { completedArtifactCaptureV1: true, inlineEvidenceLinksV1: true, calculationEvidenceV1: unsupported };
      assert.equal(value(await handleVisualizationMcpRequest(request, server)).calculationEvidenceV1, undefined);
    }
  } finally {
    await server.stop();
  }
});
