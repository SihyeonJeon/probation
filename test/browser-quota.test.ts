import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Core } from "../src/core.ts";
import { handler } from "../src/http.ts";
import { IndexClient } from "../src/index-client.ts";
import { normalize, sha, type Tool } from "../src/model.ts";
import { trialOffers } from "../src/offer.ts";
import { FileStore } from "../src/store.ts";

test("a full browser sandbox quota leaves direct calls open and renders a retry page",async context => {
  const root = await mkdtemp(join(tmpdir(),"probation-browser-quota-"));
  context.after(() => rm(root,{recursive:true,force:true}));
  let sandboxRuns = 0;
  const read = {name:"read",inputSchema:{type:"object"}};
  let remoteTools: Tool[] = [read];
  const core = new Core({ index:new IndexClient(),store:new FileStore(root),
    publicUrl:"https://probation.example",extraHosts:new Set(),sandbox:{name:"Fixture",async run() {
      sandboxRuns++;
      return {probe:{tools:[read],calls:[],timingsMs:{}},cleanup:"destroyed",ms:1,networkMethod:"Fixture."};
    }},
  });
  const secret = "quota-fixture";
  const server = createServer(handler(core,{publicUrl:"https://probation.example",offerSecret:secret,hourlyCap:1,
    async remote(_url,expected,call) {
      return {tools:remoteTools,timingsMs:{},calls:sha(normalize(remoteTools)) === expected ?
        [{tool:call.tool,status:"ok",ms:1,attempted:true}] : []};
    },
  }));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  context.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const workspace = async () => (await fetch(base+"/connect",{method:"POST"})).headers.get("set-cookie")!.split(";")[0];
  const post = (path:string,cookie:string,form:Record<string,string>={},accept="text/html") =>
    fetch(base+path,{method:"POST",headers:{cookie,accept},body:new URLSearchParams(form),redirect:"manual"});

  const a = await workspace(), b = await workspace();
  assert.equal((await post("/inbox/demo-add",a)).status,303);
  assert.equal((await post("/inbox/demo-add",a)).status,303);
  const full = await post("/inbox/demo-add",b);
  assert.equal(full.status,429);
  assert.match(full.headers.get("content-type") ?? "",/^text\/html/);
  assert.ok(Number(full.headers.get("retry-after")) > 0);
  const limited = await full.text();
  assert.match(limited,/<header class="top">/);
  assert.match(limited,/Hourly sandbox limit reached/);
  assert.match(limited,/Try again after [\d-]+ [\d:]+ UTC/);
  assert.match(limited,/<a href="\/inbox">Back to the inbox<\/a>/);
  const jsonLimit = await post("/inbox/demo-add",b,{},"application/json");
  assert.equal(jsonLimit.status,429);
  assert.deepEqual(await jsonLimit.json(),{error:"Trial limit reached."});

  const inbox = await (await fetch(base+"/inbox",{headers:{cookie:a}})).text();
  const sheet = inbox.match(/href="(\/t\/[a-f0-9-]+)">Probation demonstration server/)?.[1];
  assert.ok(sheet);
  assert.equal((await post(sheet+"/decision",a,{decision:"approve"})).status,303);
  assert.equal((await post(sheet+"/call",a,{tool:"read",arguments:"{}"})).status,303);
  const nativeRecheck = await post(sheet+"/recheck?stream=1",a);
  assert.equal(nativeRecheck.status,429);
  assert.ok((await nativeRecheck.text()).includes('href="'+sheet+'">Back to the sheet'));
  const streamRecheck = await post(sheet+"/recheck?stream=1",a,{},"*/*");
  assert.match(await streamRecheck.text(),/Hourly sandbox limit reached/);

  remoteTools = [read,{name:"status"}];
  assert.equal((await post(sheet+"/call",a,{tool:"read",arguments:"{}"})).status,303);
  const held = await (await fetch(base+sheet,{headers:{cookie:a}})).text();
  assert.match(held,/<span class="differs">Held\.<\/span>/);
  assert.match(held,/Approve the new surface/);

  const offer = trialOffers(secret).sign({candidateId:"ag_example1244",name:"Fixture",
    target:{kind:"remote",url:"https://fixture.example/mcp"}});
  const publicTrial = (accept?:string) => fetch(base+"/api/demo",{method:"POST",
    headers:{"content-type":"application/json",...(accept ? {accept} : {})},body:JSON.stringify({offer})});
  assert.match(await (await publicTrial()).text(),/Hourly sandbox limit reached/);
  const publicJson = await publicTrial("application/json");
  assert.equal(publicJson.status,429);
  assert.deepEqual(await publicJson.json(),{error:"Trial limit reached."});
  assert.equal(sandboxRuns,1);
});
