import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Core } from "../src/core.ts";
import { handler } from "../src/http.ts";
import { IndexClient } from "../src/index-client.ts";
import { normalize, sha, type Tool } from "../src/model.ts";
import type { Sandbox } from "../src/sandbox.ts";
import { FileStore } from "../src/store.ts";

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}
const target = { kind:"remote" as const,url:"https://example.com/mcp" };
const record = { id:"ag_example1244",name:"Fixture",primaryEndpointUrl:target.url };
const tool = { name:"read", description:"Read the value.", inputSchema:{type:"object"} };

test("workspace roles, holding and releasing calls, behavioral recheck and find limit",async () => {
  const root = await mkdtemp(join(tmpdir(),"probation-workspace-"));
  let tools: Tool[] = [tool];
  let hosts = ["example.com"];
  let callError = false;
  let forwarded = 0;
  const fixture = createServer(async (request,response) => {
    const chunks=[];
    for await (const chunk of request) chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString());
    const result = input.method === "tools/list" ? {tools} : {
      content:[{type:"text",text:"<fixture>"}], isError:callError,
    };
    if (input.method === "tools/call") forwarded++;
    response.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({id:input.id,jsonrpc:"2.0",result}));
  });
  const upstream = await listen(fixture);
  const rpc = async (method:string,params?:unknown) =>
    (await (await fetch(upstream,{method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})).json()).result;
  const sandbox: Sandbox = { name:"Fixture sandbox", async run(input) {
    await rpc("initialize");
    const { tools: listed } = await rpc("tools/list");
    const same = sha(normalize(listed)) === sha(normalize(input.expectedTools ?? []));
    const calls = [];
    for (const call of input.calls) {
      if (!same) break;
      const output=await rpc("tools/call",{name:call.tool,arguments:call.arguments});
      calls.push({tool:call.tool,status:output.isError?"tool_error":"ok",ms:1,untrustedData:output,attempted:true});
    }
    return {probe:{tools:listed,calls,timingsMs:{}},ms:2,cleanup:"destroyed",networkMethod:"Fixture hosts.",
      network:hosts.map(host=>({host,count:1}))};
  }};
  const hits=Array.from({length:8},(_,i)=>({ ...record,id:"ag_example124"+i }));
  const index = new IndexClient({http:async url=>{
    const path=new URL(String(url)).pathname;
    if(path.endsWith("/resolve")||path.endsWith("/search")) return Response.json({candidates:hits,results:hits});
    if(path.endsWith("/tools")) return Response.json({current:{tools:[tool]}});
    return Response.json({declared:{name:"Fixture",endpoints:[{url:target.url}]}});
  }});
  const service = createServer(handler(new Core({index,sandbox,store:new FileStore(root),publicUrl:"http://localhost",extraHosts:new Set()}),
    {publicUrl:"http://localhost",offerSecret:"fixture-secret"}));
  const base = await listen(service);
  const client = new Client({name:"fixture",version:"1"});
  try{
    const create=async()=>{
      const response=await fetch(base+"/connect",{method:"POST"});
      const html=await response.text();
      const token=html.match(/id="agent-token">([^<]*)<\/pre>/)?.[1];
      const reviewer=html.match(/#review=(reviewer\.[a-f0-9-]+\.[A-Za-z0-9_-]+)/)?.[1];
      assert.ok(token && reviewer);
      return {token,reviewer,cookie:response.headers.get("set-cookie")!.split(";")[0]};
    };
    const a=await create(),b=await create();
    await client.connect(new StreamableHTTPClientTransport(new URL(base+"/mcp"),{
      requestInit:{headers:{Authorization:"Bearer "+a.token}},
    }));
    const mcp=async(name:string,args:Record<string,unknown>)=>{
      const reply=await client.callTool({name,arguments:args});
      const text=(reply.content as {text:string}[])[0].text;
      assert.ok(!text.includes(a.reviewer) && !text.includes(b.reviewer));
      assert.equal(reply.isError ?? false,false,text);
      return JSON.parse(text);
    };
    const find=await mcp("find",{need:"fixture",limit:10});
    assert.equal(find.candidates.length,6);
    assert.match(find.limitNote,/six/);
    const listed=await mcp("trial",{candidateId:record.id,target});
    const probed=await mcp("trial",{candidateId:record.id,target,expectedHash:listed.surface.hash,
      calls:[{tool:"read",arguments:{number:1}}]});
    assert.match(probed.next.message,/Probation inbox/);
    assert.match((await mcp("evidence",{id:probed.id})).next.message,/decision/);
    assert.match((await mcp("decision",{id:probed.id})).next.message,/blocked/);
    async function decide(id:string,decision:string,headers:Record<string,string>) {
      return fetch(base+"/api/trials/"+id+"/decision",{method:"POST",headers,redirect:"manual",body:new URLSearchParams({decision})});
    }
    const invoke=(id:string)=>mcp("call",{id,tool:"read",arguments:{number:1}});
    assert.equal((await invoke(probed.id)).check.forwarded,false);
    assert.equal((await decide(probed.id,"approve",{Authorization:"Bearer "+a.token})).status,401);
    assert.equal((await decide(probed.id,"approve",{cookie:b.cookie})).status,401);
    assert.equal((await decide(listed.id,"reject",{cookie:a.cookie})).status,303);
    assert.equal((await invoke(listed.id)).check.forwarded,false);
    assert.equal((await decide(probed.id,"approve",{cookie:a.cookie})).status,303);
    assert.equal((await mcp("decision",{id:probed.id})).decision.decision,"approve");
    assert.equal((await mcp("approved",{}))[0].id,probed.id);
    const good=await invoke(probed.id);
    assert.deepEqual(good.untrustedData.content,[{type:"text",text:"<fixture>"}]);
    assert.equal(good.check.forwarded,true);
    hosts=["example.com","new.example.com"];
    callError=true;
    const recheck=await mcp("recheck",{id:probed.id});
    assert.equal(recheck.state,"matches");
    assert.deepEqual(recheck.behavior.hosts.added,["new.example.com"]);
    assert.deepEqual(recheck.behavior.probes,[{tool:"read",before:"succeeded",after:"failed"}]);
    const html=await (await fetch(base+"/t/"+probed.id,{headers:{cookie:a.cookie}})).text();
    assert.match(html,/Still matches\./);
    assert.match(html,/New hosts:.*new\.example\.com/);
    assert.match(html,/succeeded before and failed on recheck/);
    assert.match(html,/<h2>Use<\/h2>/);
    assert.match(html,/&lt;fixture&gt;/);
    const count=forwarded;
    tools=[{...tool,description:"Read the changed value."},{name:"extra"}];
    const mismatch=await invoke(probed.id);
    assert.equal(mismatch.check.forwarded,false);
    assert.equal(mismatch.check.surface,"changed");
    assert.deepEqual(mismatch.changes.untrustedData.trialOnly,["extra"]);
    assert.equal((await mcp("approved",{})).length,0);
    assert.equal((await invoke(probed.id)).check.forwarded,false);
    assert.equal(forwarded,count);
    const inboxResponse=await fetch(base+"/inbox",{headers:{cookie:a.cookie}});
    assert.equal(inboxResponse.headers.get("referrer-policy"),"same-origin");
    const inbox=await inboxResponse.text();
    assert.match(inbox,/Approve the new surface/);
    assert.match(inbox,/data-label="Last gateway check">[^<]*changed/);
    const hash=sha(normalize(tools));
    const release=await fetch(base+"/inbox/hold",{method:"POST",headers:{cookie:a.cookie},redirect:"manual",
      body:new URLSearchParams({id:probed.id,action:"approve",hash})});
    assert.equal(release.status,303);
    assert.equal((await invoke(probed.id)).check.forwarded,true);
    assert.equal(forwarded,count+1);
    const restored=await fetch(base+"/inbox/open",{method:"POST",redirect:"manual",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({review:a.reviewer})});
    assert.equal(restored.headers.get("set-cookie")?.split(";")[0],a.cookie);
  }finally{
    await client.close();
    await new Promise<void>(resolve=>service.close(()=>resolve()));
    await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    await rm(root,{recursive:true,force:true});
  }
});
