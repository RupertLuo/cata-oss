import { PRIVATE_MARKETS_TOOLS } from "./private-markets-tools.mjs";
export { PRIVATE_MARKETS_TOOLS };

export async function handlePrivateMarketsMcpRequest(request, { url, token, fetchImpl = fetch }) {
  if (request.method === "initialize") return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cata-private-markets", version: "1.0.0" } };
  if (request.method === "ping") return {};
  if (request.method === "tools/list") return { tools: PRIVATE_MARKETS_TOOLS };
  const params = request.params ?? {};
  if (request.method !== "tools/call" || !PRIVATE_MARKETS_TOOLS.some(t => t.name === params.name)) throw new Error("Unknown private markets tool.");
  const threadId = params._meta?.threadId;
  if (typeof threadId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) throw new Error("Runtime thread metadata is required; private markets access denied.");
  const endpoint = new URL("/v1/private-markets/query", url);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password) throw new Error("Private markets host must be loopback.");
  const body = JSON.stringify({ threadId, query: { name: params.name, arguments: params.arguments ?? {} } });
  if (Buffer.byteLength(body) > 256 * 1024) throw new Error("Private markets request is too large.");
  const response = await fetchImpl(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body, signal: AbortSignal.timeout(40_000), redirect: "error" });
  const result = await response.json();
  if (!response.ok || !Array.isArray(result.content)) throw new Error("Private markets host is unavailable.");
  return result;
}

export async function dispatchPrivateMarketsQuery(requestDesktop, body) {
  const response = await requestDesktop({ method: "POST", path: "/v1/desktop/private-markets/query", headers: [["content-type", "application/json"]], body: Buffer.from(JSON.stringify(body)).toString("base64") });
  if (!response || response.status < 200 || response.status >= 300) return { isError: true, content: [{ type: "text", text: "private_markets_unavailable: Account, conversation authority or data service unavailable. Do not interpret this as empty data." }] };
  const text = Buffer.from(response.body, "base64").toString("utf8");
  if (Buffer.byteLength(text) > 450_000) throw new Error("Private markets response exceeds the size limit.");
  const result = JSON.parse(text);
  if (!Array.isArray(result.content)) throw new Error("Invalid private markets response.");
  return result;
}
