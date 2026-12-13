import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Core, SandboxLimit } from "../src/core.ts";
import { handler } from "../src/http.ts";
import { IndexClient } from "../src/index-client.ts";
import { normalize, sha, trialInput, type Tool } from "../src/model.ts";
import type { Sandbox } from "../src/sandbox.ts";
import { FileStore } from "../src/store.ts";
import { trialOffers } from "../src/offer.ts";
import { failedProbeMessage, Workspaces } from "../src/workspace.ts";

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
  let starts = 0;
  let lastExtraHosts: string[] = [];
  const presetHost = "gateway.example.com";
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
    starts++;
    lastExtraHosts = input.extraHosts;
    await rpc("initialize");
    const { tools: listed } = await rpc("tools/list");
    const same = sha(normalize(listed)) === sha(normalize(input.expectedTools ?? []));
    const calls = [];
    for (const call of input.calls) {
      if (!same && !input.preset) break;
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
  const service = createServer(handler(new Core({index,sandbox,store:new FileStore(root),publicUrl:"http://localhost",extraHosts:new Set([presetHost])}),
    {publicUrl:"http://localhost",offerSecret:"fixture-secret",
      publicProbes:{[record.id]:[{tool:"read",arguments:{number:1}}]},publicHosts:{[record.id]:[presetHost]}}));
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
    const demo = async () => {
      const response = await fetch(base+"/demo-mcp/"+a.token.split(".")[1],{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"}),
      });
      assert.equal(response.status,200);
      return (await response.json()).result.tools.map(({name}:{name:string})=>name);
    };
    assert.deepEqual(await demo(),["read"]);
    assert.equal((await fetch(base+"/inbox/demo-change",{method:"POST",headers:{cookie:a.cookie}})).status,200);
    assert.deepEqual(await demo(),["read","status"]);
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
    assert.deepEqual(await mcp("approved",{}),{servers:[],message:"Nothing is approved yet. Use find and trial."});
    const listed=await mcp("trial",{candidateId:record.id,target});
    assert.match(listed.next.message,/^No probe call has run yet\./);
    const probed=await mcp("trial",{candidateId:record.id,target,expectedHash:listed.surface.hash,
      calls:[{tool:"read",arguments:{number:1}}]});
    assert.match(probed.next.message,/Probation inbox/);
    assert.doesNotMatch(probed.next.message,/No probe call has run yet/);
    assert.match((await mcp("evidence",{id:probed.id})).next.message,/decision/);
    assert.match((await mcp("decision",{id:probed.id})).next.message,/blocked/);
    async function decide(id:string,decision:string,headers:Record<string,string>) {
      return fetch(base+"/api/trials/"+id+"/decision",{method:"POST",headers,redirect:"manual",body:new URLSearchParams({decision})});
    }
    const invoke=(id:string)=>mcp("call",{id,tool:"read",arguments:{number:1}});
    const reviewCall=(id:string,headers:Record<string,string>,args="{}") => fetch(base+"/t/"+id+"/call",{
      method:"POST",headers,redirect:"manual",body:new URLSearchParams({tool:"read",arguments:args}),
    });
    assert.equal((await invoke(probed.id)).check.forwarded,false);
    assert.equal((await decide(probed.id,"approve",{Authorization:"Bearer "+a.token})).status,401);
    assert.equal((await decide(probed.id,"approve",{cookie:b.cookie})).status,401);
    assert.equal((await decide(listed.id,"reject",{cookie:a.cookie})).status,303);
    assert.equal((await invoke(listed.id)).check.forwarded,false);
    const startAfterReject = starts;
    for (const input of [{candidateId:record.id},{candidateId:record.id,target,expectedHash:listed.surface.hash,calls:[{tool:"read",arguments:{}}]}]) {
      const response = await fetch(base+"/api/trials",{
        method:"POST",headers:{authorization:"Bearer "+a.token,"content-type":"application/json"},body:JSON.stringify(input),
      });
      assert.equal(response.status,409);
      assert.equal((await response.json()).error,"The person rejected this server for this workspace. Try another candidate from find.");
    }
    assert.equal(starts,startAfterReject);
    const reopen = (id:string,headers:Record<string,string>) => fetch(base+"/t/"+id+"/reopen-trials",
      {method:"POST",headers,redirect:"manual",body:new URLSearchParams()});
    assert.match(await (await fetch(base+"/t/"+listed.id,{headers:{cookie:a.cookie}})).text(),/Allow trials of this server again/);
    assert.equal((await reopen(listed.id,{authorization:"Bearer "+a.token})).status,401);
    assert.equal((await reopen(listed.id,{cookie:b.cookie})).status,401);
    assert.equal((await reopen(listed.id,{cookie:a.cookie})).status,303);
    assert.equal((await decide(probed.id,"approve",{cookie:a.cookie})).status,303);
    assert.equal((await mcp("decision",{id:probed.id})).decision.decision,"approve");
    const usable=await mcp("approved",{});
    assert.match(usable.message,/Use call with an entry's id.*No new trial is needed/);
    assert.equal(usable.servers[0].id,probed.id);
    assert.deepEqual(usable.servers[0].callExample,{id:probed.id,tool:"read",arguments:{}});
    assert.equal(usable.servers[0].untrustedData.callExample,undefined);
    const beforeRepeat=starts;
    for (const input of [{candidateId:record.id},{candidateId:record.id,target,calls:[{tool:"read",arguments:{}}]}]) {
      const repeat=await mcp("trial",input);
      assert.equal(repeat.id,probed.id);
      assert.equal(repeat.state,"already approved");
      assert.match(repeat.message,/^Use call with this id\. Run recheck/);
    }
    assert.equal(starts,beforeRepeat);
    const good=await invoke(probed.id);
    assert.deepEqual(good.untrustedData.content,[{type:"text",text:"<fixture>"}]);
    assert.equal(good.check.forwarded,true);
    assert.equal((await reviewCall(probed.id,{Authorization:"Bearer "+a.token})).status,401);
    assert.equal((await reviewCall(probed.id,{cookie:b.cookie})).status,401);
    assert.equal((await reviewCall(probed.id,{cookie:a.cookie},"[]")).status,400);
    const fromSheet=await reviewCall(probed.id,{cookie:a.cookie});
    assert.equal(fromSheet.headers.get("location"),"/t/"+probed.id+"#use");
    const reviewUse=(await mcp("evidence",{id:probed.id})).use.at(-1);
    assert.equal(reviewUse.source,"review_page");
    assert.equal(reviewUse.forwarded,true);
    assert.equal(reviewUse.surface,"matches");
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
    assert.match(html,/<h2 id="use">Use<\/h2>/);
    assert.match(html,/<option value="read">read<\/option>/);
    assert.match(html,/&lt;fixture&gt;/);
    const count=forwarded;
    tools=[{...tool,description:"Read the changed value."},{name:"extra"}];
    const mismatch=await invoke(probed.id);
    assert.equal(mismatch.check.forwarded,false);
    assert.equal(mismatch.check.surface,"changed");
    assert.deepEqual(mismatch.changes.untrustedData.trialOnly,["extra"]);
    assert.equal((await mcp("approved",{})).servers.length,0);
    const heldProbe=await client.callTool({name:"trial",arguments:{candidateId:record.id,target,calls:[{tool:"read",arguments:{}}]}});
    assert.equal(heldProbe.isError,true);
    assert.match((heldProbe.content as {text:string}[])[0].text,/Held and stopped servers cannot run probes/);
    assert.equal((await invoke(probed.id)).check.forwarded,false);
    assert.equal((await reviewCall(probed.id,{cookie:a.cookie})).status,303);
    const heldUse=(await mcp("evidence",{id:probed.id})).use.at(-1);
    assert.equal(heldUse.source,"review_page");
    assert.equal(heldUse.forwarded,false);
    assert.equal(heldUse.surface,"unchecked");
    assert.equal(heldUse.refusal,"held");
    const heldSheet = await (await fetch(base+"/t/"+probed.id,{headers:{cookie:a.cookie}})).text();
    const heldSummary = /<ul class="findings"><li><span class="differs">Held\.<\/span> The tool list changed after approval: Added: <span class="quoted">extra<\/span>\. Changed: <span class="quoted">read<\/span>\. Calls are refused until you approve the new list or stop using the server\./;
    assert.match(heldSheet,heldSummary);
    assert.match(heldSheet,/<p class="decided">[^<]*<\/p><form class="decision" method="post" action="\/inbox\/hold">/);
    const agentSheet = await (await fetch(base+"/t/"+probed.id,{headers:{authorization:"Bearer "+a.token}})).text();
    assert.match(agentSheet,heldSummary);
    assert.doesNotMatch(agentSheet,/action="\/inbox\/hold"/);
    assert.match(heldSheet,/<td data-label="Surface" class="differs">held<\/td>/);
    assert.match(heldSheet,/<td data-label="Outcome">Refused<span class="sub">held<\/span><\/td>/);
    assert.equal(forwarded,count);
    const inboxResponse=await fetch(base+"/inbox",{headers:{cookie:a.cookie}});
    assert.equal(inboxResponse.headers.get("referrer-policy"),"same-origin");
    const inbox=await inboxResponse.text();
    assert.match(inbox,/Approve the new surface/);
    assert.match(inbox,/data-label="Last gateway check">[^<]*changed/);
    const holdForm = /<form class="decision" method="post" action="\/inbox\/hold">.*?<\/form>/;
    assert.equal(heldSheet.match(holdForm)?.[0],inbox.match(holdForm)?.[0]);
    const hash=sha(normalize(tools));
    const release=await fetch(base+"/inbox/hold",{method:"POST",headers:{cookie:a.cookie},redirect:"manual",
      body:new URLSearchParams({id:probed.id,action:"approve",hash})});
    assert.equal(release.status,303);
    assert.doesNotMatch(await (await fetch(base+"/t/"+probed.id,{headers:{cookie:a.cookie}})).text(),heldSummary);
    assert.equal((await invoke(probed.id)).check.forwarded,true);
    assert.equal(forwarded,count+1);
    tools = [tool,{name:"replacement"}];
    assert.equal((await invoke(probed.id)).check.surface,"changed");
    const stop = await fetch(base+"/inbox/hold",{method:"POST",headers:{cookie:a.cookie},redirect:"manual",
      body:new URLSearchParams({id:probed.id,action:"stop",hash:sha(normalize(tools))})});
    assert.equal(stop.status,303);
    assert.doesNotMatch(await (await fetch(base+"/t/"+probed.id,{headers:{cookie:a.cookie}})).text(),/action="\/inbox\/hold"/);
    assert.equal((await decide(probed.id,"approve",{cookie:a.cookie})).status,409);
    assert.equal((await client.callTool({name:"trial",arguments:{candidateId:record.id,target}})).isError,true);
    assert.match(await (await fetch(base+"/t/"+probed.id,{headers:{cookie:a.cookie}})).text(),/Allow trials of this server again/);
    assert.equal((await reopen(probed.id,{cookie:a.cookie})).status,303);
    const replacement = await mcp("trial",{candidateId:record.id,target});
    assert.equal((await decide(replacement.id,"approve",{cookie:a.cookie})).status,303);
    assert.deepEqual((await mcp("approved",{})).servers.map(({id}:{id:string})=>id),[replacement.id]);
    assert.equal((await invoke(probed.id)).check.forwarded,false);
    for (let n=0;n<101;n++) {
      const refused = await mcp("call",{id:replacement.id,tool:"absent",arguments:{n}});
      assert.equal(refused.check.forwarded,false);
    }
    assert.equal((await invoke(replacement.id)).check.forwarded,true);
    const latest = (await mcp("evidence",{id:replacement.id})).use;
    assert.equal(latest.length,100);
    assert.equal(latest.at(-1).forwarded,true);
    const restored=await fetch(base+"/inbox/open",{method:"POST",redirect:"manual",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({review:a.reviewer})});
    assert.equal(restored.headers.get("set-cookie")?.split(";")[0],a.cookie);

    callError=false;
    const offer=trialOffers("fixture-secret").sign({candidateId:record.id,name:record.name,target});
    const visitor = await fetch(base+"/api/demo",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({offer})});
    assert.match(await visitor.text(),/"url":"\/t\//);
    assert.deepEqual(lastExtraHosts,[presetHost]);
    const started=await fetch(base+"/api/demo",{method:"POST",headers:{cookie:b.cookie,"Content-Type":"application/json"},
      body:JSON.stringify({offer})});
    assert.equal(started.headers.get("set-cookie"),null);
    const updates=(await started.text()).trim().split("\n").map(line=>JSON.parse(line));
    assert.deepEqual(lastExtraHosts,[]);
    const trialUrl=updates.at(-1).url;
    const browserId=trialUrl.split("/").at(-1);
    assert.match(await (await fetch(base+"/inbox",{headers:{cookie:b.cookie}})).text(),new RegExp(trialUrl));
    assert.equal((await fetch(base+trialUrl+".json",{headers:{cookie:a.cookie}})).status,404);
    const browserSheet=await (await fetch(base+trialUrl+".json",{headers:{cookie:b.cookie}})).json();
    assert.equal(browserSheet.workspaceId,b.token.split(".")[1]);
    assert.equal(browserSheet.calls.items[0].status,"ok");
    assert.equal((await decide(browserId,"approve",{cookie:b.cookie})).status,303);
    assert.equal((await reviewCall(browserId,{cookie:b.cookie})).status,303);
    const secondAgent = new Client({name:"second-workspace",version:"1"});
    try {
      await secondAgent.connect(new StreamableHTTPClientTransport(new URL(base+"/mcp"),{
        requestInit:{headers:{Authorization:"Bearer "+b.token}},
      }));
      const reply = await secondAgent.callTool({name:"call",arguments:{id:browserId,tool:"read",arguments:{}}});
      assert.equal(JSON.parse((reply.content as {text:string}[])[0].text).check.forwarded,true);
    } finally { await secondAgent.close(); }
  }finally{
    await client.close();
    await new Promise<void>(resolve=>service.close(()=>resolve()));
    await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    await rm(root,{recursive:true,force:true});
  }
});

test("a new npm version gets a fresh trial even when an older version was approved",async () => {
  const root = await mkdtemp(join(tmpdir(),"probation-version-"));
  let version = "1.0.0";
  const starts: string[] = [];
  class PackageIndex extends IndexClient {
    override async details() {
      return { record:{observed:{package:{registry:"npm",name:"fixture-mcp",latestVersion:version}}},
        unavailable:[], requests:[] };
    }
  }
  const core = new Core({
    index:new PackageIndex(),store:new FileStore(root),publicUrl:"http://localhost",extraHosts:new Set(),
    sandbox:{name:"Fixture sandbox",async run(input){
      assert.equal(input.target.kind,"npm");
      if(input.target.kind==="npm") starts.push(input.target.version);
      return {probe:{tools:[tool],calls:[],timingsMs:{}},ms:1,cleanup:"destroyed",networkMethod:"Fixture."};
    }},
  });
  const workspaces = new Workspaces(core,true);
  try {
    const workspace = await workspaces.create();
    const input = trialInput.parse({candidateId:record.id});
    const first = await workspaces.trial(workspace,input);
    await workspaces.review(workspace,first.id,"approve","");
    const repeat = await workspaces.trial(workspace,input);
    assert.equal(repeat.state,"already approved");
    assert.equal(repeat.id,first.id);
    version="2.0.0";
    const changed = await workspaces.trial(workspace,input);
    assert.equal(changed.state,"finished");
    assert.notEqual(changed.id,first.id);
    assert.deepEqual(starts,["1.0.0","2.0.0"]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("failed probes give a retry hand-off with or without refused hosts", () => {
  const call = {tool:"read",status:"tool_error",ms:1,arguments:{}};
  const items = [{host:"outside.example",stage:"call_0"},{host:"outside.example",stage:"initialize"}];
  const network = {items:null,method:"Test",refused:{items,truncated:false,method:"Test"}};
  const calls = {items:[call],method:"Test"};
  assert.equal(failedProbeMessage({calls,network}), 'A probe call failed, and the sandbox refused connections to "outside.example". This server may need those hosts to work. Try another candidate from find.');
  assert.match(failedProbeMessage({calls,network:{...network,refused:undefined}})!, /Compare the arguments/);
  assert.equal(failedProbeMessage({calls:{...calls,items:[{...call,status:"ok_output_omitted"}]},network}), undefined);
});

test("reviewer host grants come from a workspace sheet and stay pinned on approval", async () => {
  const root = await mkdtemp(join(tmpdir(),"probation-host-grant-"));
  const gateway = "gateway.example.com", other = "other.example.com";
  const target = {kind:"npm" as const,name:"fixture-mcp",version:"1.0.0"};
  const requests: Parameters<Sandbox["run"]>[0][] = [];
  let changedPinnedSurface = false;
  let admitted = 0, released = 0, quotaFull = false;
  class PackageIndex extends IndexClient {
    override async details() {
      return {record:{observed:{package:{registry:"npm",name:target.name,latestVersion:target.version}}},
        unavailable:[],requests:[]};
    }
  }
  const sandbox: Sandbox = {name:"Fixture",async run(input) {
    requests.push(input);
    const status = input.extraHosts.includes(gateway) ? "ok" : "tool_error";
    const changed = input.extraHosts.includes(other) || changedPinnedSurface;
    const refused = [gateway,other].find(host => !input.extraHosts.includes(host))!;
    return {probe:{tools:changed ? [{...tool,name:"renamed"}] : [tool],
      ...(changed ? {failure:{stage:"probe",code:"surface_mismatch"}} : {}),
      calls:changed ? [] : input.calls.map(call=>({tool:call.tool,status,ms:1,attempted:true})),
      timingsMs:{},refusedHosts:{items:[{host:refused,stage:"initialize"}],truncated:false}},
      ms:1,cleanup:"destroyed",networkMethod:"Fixture."};
  }};
  const core = new Core({index:new PackageIndex(),store:new FileStore(root),publicUrl:"https://probation.example",extraHosts:new Set([gateway]),sandbox});
  const server = createServer(handler(core,{publicUrl:"https://probation.example",offerSecret:"host-grant-fixture",npmEnabled:true,
    async admitSandbox() {
      if (quotaFull) throw new SandboxLimit("hourly",Date.now()+60000);
      admitted++;
      return async () => { released++; };
    },
  }));
  const url = await listen(server);
  const workspace = async () => {
    const response = await fetch(url+"/connect",{method:"POST"});
    const html = await response.text();
    return {cookie:response.headers.get("set-cookie")!.split(";")[0],agent:html.match(/id="agent-token">([^<]+)/)![1]};
  };
  const run = (agent:string,input:unknown) => fetch(url+"/api/trials",{method:"POST",
    headers:{authorization:"Bearer "+agent,"content-type":"application/json"},body:JSON.stringify(input)});
  const post = (path:string, headers:Record<string,string>, body:Record<string,string>={}) => fetch(url+path,
    {method:"POST",headers,body:new URLSearchParams(body),redirect:"manual"});
  try {
    const a = await workspace(), b = await workspace();
    const input = {candidateId:record.id,target};
    const listing = await (await run(a.agent,input)).json();
    const probe = {tool:"read",arguments:{query:"example"}};
    const trial = await (await run(a.agent,{...input,expectedHash:listing.surface.hash,calls:[probe]})).json();
    assert.match(trial.next.message,/The person can allow it from the sheet/);
    const path = "/t/"+trial.id+"/allow-hosts";
    const startCount = requests.length;
    assert.equal((await post(path,{Authorization:"Bearer "+a.agent})).status,401);
    assert.equal((await post(path,{Cookie:b.cookie})).status,401);
    assert.equal((await post(path,{Cookie:a.cookie,Origin:"https://outside.example"})).status,403);
    assert.equal((await post(path,{Cookie:a.cookie},{hosts:other})).status,400);
    assert.equal((await run(a.agent,{...input,extraHosts:[gateway]})).status,403);
    assert.equal(requests.length,startCount);

    const result = await post(path,{Cookie:a.cookie,Origin:"https://probation.example"});
    assert.equal(result.status,303);
    assert.equal(admitted,1);
    assert.equal(released,1);
    assert.deepEqual(requests.at(-1)?.extraHosts,[gateway]);
    assert.deepEqual(requests.at(-1)?.calls,[probe]);
    const sheetPath = result.headers.get("location")!;
    const rerun = await (await fetch(url+sheetPath+".json",{headers:{Cookie:a.cookie}})).json();
    assert.deepEqual(rerun.reviewerHosts,[gateway]);
    assert.equal(rerun.calls.items[0].status,"ok");
    assert.match(await (await fetch(url+"/inbox",{headers:{Cookie:a.cookie}})).text(),new RegExp(sheetPath));
    await run(a.agent,input);
    assert.deepEqual(requests.at(-1)?.extraHosts,[gateway]);
    await run(b.agent,input);
    assert.deepEqual(requests.at(-1)?.extraHosts,[]);
    assert.equal((await post(sheetPath+"/decision",{Cookie:a.cookie},{decision:"approve"})).status,303);
    const beforeBrowserCall = admitted;
    assert.equal((await post(sheetPath+"/call",{Cookie:a.cookie},{tool:"read",arguments:"{}"})).status,303);
    assert.equal(admitted,beforeBrowserCall+1);
    assert.equal(released,admitted);
    quotaFull = true;
    const beforeDenied = requests.length;
    const cappedCall = await post(sheetPath+"/call",{Cookie:a.cookie,Accept:"text/html"},{tool:"read",arguments:"{}"});
    assert.equal(cappedCall.status,429);
    assert.ok((await cappedCall.text()).includes('href="'+sheetPath+'">Back to the sheet'));
    assert.equal((await post(path,{Cookie:a.cookie},{ })).status,429);
    assert.equal(requests.length,beforeDenied);
    quotaFull = false;

    const secondGrant = await post(sheetPath+"/allow-hosts",{Cookie:a.cookie});
    assert.equal(secondGrant.status,303);
    assert.deepEqual(requests.at(-1)?.extraHosts,[other]);
    const withheld = await (await fetch(url+secondGrant.headers.get("location")+".json",{headers:{Cookie:a.cookie}})).json();
    const workspaces = new Workspaces(core,true);
    const id = a.agent.split(".")[1];
    const handoff = await workspaces.evidence(id,withheld.id);
    assert.ok("next" in handoff);
    assert.match(handoff.next?.message??"",/expectedHash set to the new surface hash/);
    const inbox = await (await fetch(url+"/inbox",{headers:{Cookie:a.cookie}})).text();
    for (const label of ["listing only","probe failed","probe succeeded","probe not sent"]) {
      assert.match(inbox,new RegExp('<span class="facts">npm package · [0-9]{2}:[0-9]{2} UTC · '+label+'<'));
    }
    const decision = await workspaces.decision(id,rerun.id);
    assert.deepEqual(decision.decision?.extraHosts,[gateway]);
    const reviewerPage = await (await fetch(url+"/t/"+listing.id,{headers:{Cookie:a.cookie}})).text();
    assert.match(reviewerPage,/Hosts allowed by the person: .*other\.example\.com.*Stop allowing these hosts/);
    assert.doesNotMatch(await (await fetch(url+"/t/"+listing.id,{headers:{Authorization:"Bearer "+a.agent}})).text(),/Stop allowing these hosts/);
    const revoke = "/t/"+listing.id+"/revoke-hosts";
    assert.equal((await post(revoke,{Authorization:"Bearer "+a.agent})).status,401);
    assert.equal((await post(revoke,{Cookie:b.cookie})).status,401);
    assert.equal((await post(revoke,{Cookie:a.cookie,Origin:"https://outside.example"})).status,403);
    assert.equal((await post(revoke,{Cookie:a.cookie})).status,303);
    assert.doesNotMatch(await (await fetch(url+"/t/"+listing.id,{headers:{Cookie:a.cookie}})).text(),/Stop allowing these hosts/);
    const client = new Client({name:"host-policy",version:"1"});
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp"),{
        requestInit:{headers:{Authorization:"Bearer "+a.agent}},
      }));
      const before = requests.length;
      for (const [name,input] of [["call",{id:rerun.id,...probe}],["recheck",{id:rerun.id}]] as const) {
        const response = await client.callTool({name,arguments:{...input,extraHosts:[gateway]}});
        assert.equal(response.isError,true);
        assert.equal((response.content as {text:string}[])[0].text,"One or more extra hosts need service approval.");
      }
      assert.equal(requests.length,before);
    } finally { await client.close(); }
    assert.equal((await workspaces.call(id,rerun.id,probe)).check.forwarded,true);
    assert.deepEqual(requests.at(-1)?.extraHosts,[gateway]);
    await workspaces.recheck(id,rerun.id);
    assert.deepEqual(requests.at(-1)?.extraHosts,[gateway]);
    assert.equal((await post(path,{Cookie:a.cookie})).status,303);
    assert.deepEqual((await workspaces.reviewOptions(id,listing.id)).grantedHosts,[gateway]);
    changedPinnedSurface = true;
    assert.equal((await workspaces.call(id,rerun.id,probe)).check.surface,"changed");
    await workspaces.reviewHold(id,rerun.id,"stop",sha(normalize([{...tool,name:"renamed"}])));
    assert.deepEqual((await workspaces.reviewOptions(id,listing.id)).grantedHosts,[]);
    await workspaces.reopen(id,rerun.id);
    changedPinnedSurface = false;
    assert.equal((await post(path,{Cookie:a.cookie})).status,303);
    assert.deepEqual((await workspaces.reviewOptions(id,listing.id)).grantedHosts,[gateway]);
    assert.equal((await post("/t/"+listing.id+"/decision",{Cookie:a.cookie},{decision:"reject"})).status,303);
    assert.deepEqual((await workspaces.reviewOptions(id,listing.id)).grantedHosts,[]);
    await workspaces.reopen(id,listing.id);
    assert.equal((await run(a.agent,input)).status,201);
    assert.deepEqual(requests.at(-1)?.extraHosts,[]);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(root,{recursive:true,force:true});
  }
});
