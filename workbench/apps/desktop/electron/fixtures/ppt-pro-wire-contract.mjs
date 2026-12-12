// Synthetic cross-language fixture: execute the real MCP and desktop serializers, no network/account.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { handlePptProMcpRequest, dispatchPptPro, PPT_PRO_TOOLS } from "../ppt-pro-mcp.mjs";

export async function serializedPptProContractCases() {
  const calls = [
    { name: "list_templates", arguments: {} },
    { name: "prepare_template", arguments: { templateId: "personal-contract-template" } },
  ];
  const bodies = [];
  for (const call of calls) {
    await handlePptProMcpRequest({ method: "tools/call", params: {
      ...call, _meta: { threadId: "contract-origin", turnId: "contract-turn", itemId: "contract-item" },
    } }, {
      url: "http://127.0.0.1:1", token: "synthetic-test-token",
      fetchImpl: async (_url, request) => ({ ok: true, json: () => dispatchPptPro(async (desktop) => {
        bodies.push(JSON.parse(Buffer.from(desktop.body, "base64").toString("utf8")));
        return { status: 200, body: Buffer.from("{}").toString("base64") };
      }, JSON.parse(request.body)) }),
    });
  }
  return bodies;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(await serializedPptProContractCases())}\n`);
}
