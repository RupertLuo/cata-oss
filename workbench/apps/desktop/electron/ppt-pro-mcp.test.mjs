import test from "node:test";
import assert from "node:assert/strict";
import { handlePptProMcpRequest, dispatchPptPro, PPT_PRO_TOOLS } from "./ppt-pro-mcp.mjs";
import { serializedPptProContractCases } from "./fixtures/ppt-pro-wire-contract.mjs";

test("chat tools prepare assets in the current thread without spawning a task", async () => {
  assert.deepEqual(PPT_PRO_TOOLS.map(t => t.name), ["list_templates", "prepare_template"]);
  const bodies = await serializedPptProContractCases();
  assert.deepEqual(bodies.map(b => b.operation), [{ action: "listTemplates" }, { action: "prepareTemplate", templateId: "personal-contract-template" }]);
  assert.ok(bodies.every(b => b.threadId === "contract-origin" && b.turnId === "contract-turn"));
});

test("retired child operations and forged identity cannot reach the host", async () => {
  const meta = { threadId: "origin", turnId: "turn", itemId: "item" };
  const server = { url: "http://127.0.0.1:1", token: "test", fetchImpl: () => { throw new Error("transport must not run"); } };
  for (const name of ["start", "status", "cancel"]) {
    await assert.rejects(handlePptProMcpRequest({ method: "tools/call", params: { name, arguments: {}, _meta: meta } }, server), /Unknown/);
  }
  await assert.rejects(handlePptProMcpRequest({ method: "tools/call", params: { name: "prepare_template", arguments: { templateId: "personal-test", threadId: "foreign" }, _meta: meta } }, server), /Invalid/);
  await assert.rejects(handlePptProMcpRequest({ method: "tools/call", params: { name: "prepare_template", arguments: { templateId: "personal-test" } } }, server), /metadata/);
});

test("template errors do not disclose private backend diagnostics", async () => {
  const result = await dispatchPptPro(async () => ({ status: 409, body: Buffer.from(JSON.stringify({ code: "account_changed", message: "private-account-secret" })).toString("base64") }), {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /account_changed/);
  assert.doesNotMatch(JSON.stringify(result), /private-account-secret/);
});
