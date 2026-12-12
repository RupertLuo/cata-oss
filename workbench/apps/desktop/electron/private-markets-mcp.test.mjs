import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handlePrivateMarketsMcpRequest, dispatchPrivateMarketsQuery } from "./private-markets-mcp.mjs";
import { startBrowserToolServer } from "./browser-tool-server.mjs";
const call = { method: "tools/call", params: { name: "vc_search", _meta: { threadId: "thread-a" }, arguments: { limit: 1 } } };

test("preinstalled mode initializes and lists eleven tools including M&A offline, without Python or credentials", () => {
  const input = [{jsonrpc:"2.0",id:1,method:"initialize"},{jsonrpc:"2.0",id:2,method:"tools/list"}].map(JSON.stringify).join("\n")+"\n";
  const child = spawnSync(process.execPath,[fileURLToPath(new URL("./browser/browser-use-mcp.mjs",import.meta.url)),"--private-markets"],{input,encoding:"utf8",env:{CATALYST_BROWSER_MCP_URL:"http://127.0.0.1:1",CATALYST_BROWSER_MCP_TOKEN:"fixture"}});
  assert.equal(child.status,0,child.stderr);
  const replies=child.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(replies.find(x=>x.id===1).result.serverInfo.name,"cata-private-markets");
  const tools = replies.find(x=>x.id===2).result.tools;
  assert.equal(tools.length,11);
  assert.ok(tools.some(tool => tool.name === "ma_search"));
  assert.ok(tools.some(tool => tool.name === "ma_event_details"));
});
test("managed host requires capability and forwards bounded tool calls without credentials", async t => {
  let captured;
  const server=await startBrowserToolServer({dispatch:()=>{},dispatchPrivateMarkets:body=>dispatchPrivateMarketsQuery(async descriptor=>{
    assert.equal(descriptor.path,"/v1/desktop/private-markets/query");
    captured=JSON.parse(Buffer.from(descriptor.body,"base64"));
    return {status:200,body:Buffer.from(JSON.stringify({content:[],structuredContent:{rows:[{company:"fixture"}]}})).toString("base64")};
  },body)});
  t.after(()=>server.stop());
  assert.equal((await fetch(server.url+"/v1/private-markets/query",{method:"POST",body:"{}"})).status,401);
  const result=await handlePrivateMarketsMcpRequest(call,server);
  assert.deepEqual(captured,{threadId:"thread-a",query:{name:"vc_search",arguments:{limit:1}}});
  assert.equal(result.structuredContent.rows.length,1);
  for (const [name, arguments_] of [["ma_search", {company:"fixture",limit:1}],
    ["ma_event_details", {event_id:"001",section:"targets",limit:1}]]) {
    const maCall = {...call, params:{...call.params, name, arguments:arguments_}};
    const result = await handlePrivateMarketsMcpRequest(maCall,server);
    assert.deepEqual(captured,{threadId:"thread-a",query:{name,arguments:arguments_}});
    assert.equal(result.structuredContent.rows.length,1);
  }
});
test("missing thread, arbitrary tools and non-loopback hosts fail before fetch", async()=>{
  const opts={url:"http://127.0.0.1:1",token:"fixture",fetchImpl:()=>{throw Error("must not fetch")}};
  await assert.rejects(handlePrivateMarketsMcpRequest({...call,params:{name:"vc_search",arguments:{threadId:"forged"}}},opts),/thread metadata/);
  await assert.rejects(handlePrivateMarketsMcpRequest({...call,params:{...call.params,name:"sql"}},opts),/Unknown/);
  await assert.rejects(handlePrivateMarketsMcpRequest(call,{...opts,url:"https://evil.test"}),/loopback/);
});
test("account errors redact diagnostics and preserve missing-device authorization as a tool error",async()=>{
  const denied=await dispatchPrivateMarketsQuery(async()=>({status:403,body:"secret"}),{});
  assert.equal(denied.isError,true);assert.ok(!JSON.stringify(denied).includes("secret"));
  const payload={isError:true,content:[{type:"text",text:"private_markets_device_authorization_required"}]};
  assert.deepEqual(await dispatchPrivateMarketsQuery(async()=>({status:200,body:Buffer.from(JSON.stringify(payload)).toString("base64")}),{}),payload);
});
