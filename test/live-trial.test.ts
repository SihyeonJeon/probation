import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Core } from "../src/core.ts";
import { handler } from "../src/http.ts";
import { IndexClient } from "../src/index-client.ts";
import { liveTrialRecord } from "../src/offer.ts";
import { RecordedStore } from "../src/recorded-store.ts";
import { FileStore } from "../src/store.ts";

test("the featured form starts a listing only after POST and falls back at quota", async context => {
  const root = await mkdtemp(join(tmpdir(),"probation-live-trial-"));
  const store = await RecordedStore.open(new FileStore(root));
  let lookups = 0;
  let runs = 0;
  const core = new Core({ index:new IndexClient({async http() {
    lookups++;
    throw new Error("The featured trial uses its recorded index reference.");
  }}),store,publicUrl:"https://probation.example",extraHosts:new Set(),sandbox:{name:"Fixture",
    async run(trial) {
      runs++;
      assert.deepEqual(trial.target,{kind:"npm",name:"@pipeworx/mcp-calendly",version:"0.2.2"});
      assert.deepEqual(trial.calls,[]);
      assert.deepEqual(trial.extraHosts,[]);
      return { probe:{tools:[{name:"list_event_types"}],calls:[],timingsMs:{},
        refusedHosts:{items:[{host:"gateway.pipeworx.io",stage:"tools_list"}],truncated:false},
        plantedFiles:{complete:true,items:[{path:".env",opened:false,accessed:false}]}},
        ms:20,cleanup:"destroyed",networkMethod:"Fixture." };
    },
  }});
  const server = createServer(handler(core,{publicUrl:"https://probation.example",hourlyCap:1,offerSecret:"live-trial-test"}));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  context.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root,{recursive:true,force:true});
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const home = await (await fetch(base+"/")).text();
  assert.match(home,/<button class="plain" type="submit">Find candidates<\/button>/);
  assert.match(home,/<form class="presets" action="\/live-trial" method="post"><button class="primary" type="submit"><small>Run a live trial now: no account, about 25 seconds<\/small><\/button><\/form>\s*<p class="presets">Or start from one:/);
  assert.match(home, /reports what happened next\.<\/p><p class="note">In a seeded test of nine server changes, the per-call check and a recheck caught 6\.<\/p>/);
  const receiptTrial = "/t/74ae5bce-5f6c-46e7-a8c0-8ac8df07b450";
  assert.ok(home.includes("Signed in Wellknown's receipt format. <a href=\""+receiptTrial+"/receipt.json\">Receipt JSON"));
  const body = await (await fetch(base+receiptTrial+".json")).json();
  const proof = await fetch(base+receiptTrial+"/receipt.json");
  assert.equal(proof.status,200);
  assert.deepEqual(await proof.json(),body.receipt.signed);
  const receiptPage = await (await fetch(base+receiptTrial)).text();
  assert.match(receiptPage,/signed receipt<\/a><\/p><p class="how">Verify this receipt at Wellknown\./);
  assert.match(receiptPage,/--data-binary @- https:\/\/wellknown\.network\/api\/v1\/receipts\/verify/);
  const recent = home.split('<h2 id="trials">')[1];
  assert.ok(recent);
  assert.doesNotMatch(recent,/<td[^>]*>\s*<\/td>/);
  assert.doesNotMatch(recent,/>Waiting</);
  assert.match(recent,/>FetchMCP API<.*?data-label="Need">Unavailable<.*?data-label="Decision">Recorded trial</s);
  assert.match(recent,/>SaturnSQL<.*?data-label="Decision">Could not be tried</s);
  const find = await (await fetch(base+"/find?need=list+calendar+events")).text();
  assert.match(find,/Recorded candidates.*Calendly \(Unofficial\)/s);
  assert.equal(lookups,0);

  const readOnly = await fetch(base+"/live-trial",{redirect:"manual"});
  assert.equal(readOnly.status,303);
  assert.equal(readOnly.headers.get("location"),"/");
  assert.equal(readOnly.headers.get("set-cookie"),null);
  assert.doesNotMatch(await readOnly.text(),/data-offer|browser-trial/);
  assert.equal(runs,0);
  const page = await (await fetch(base+"/live-trial",{method:"POST"})).text();
  const offer = page.match(/data-offer="([^"]+)"/)?.[1];
  assert.ok(offer);
  const shortcut = await fetch(base + "/trial?" + new URLSearchParams({candidate:"ag_yfebfc3qzfn8",offer}));
  assert.equal(shortcut.status,400);
  assert.equal(runs,0);
  const start = async () => {
    const response = await fetch(base+"/api/demo",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({offer})});
    assert.equal(response.status,200);
    return (await response.text()).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
  };
  const events = await start();
  assert.match(events[0].html,/The page updates as each step finishes/);
  const final = events.at(-1);
  assert.notEqual(final.url,"/t/"+liveTrialRecord);
  assert.match(final.html,/The index observed 10 tools/);
  assert.match(final.html,/Wellknown’s saved observation/);
  assert.match(final.html,/Hosts refused/);
  assert.match(final.html,/Did not open the planted credential files/);
  const saved = await (await fetch(base+final.url+".json")).json();
  assert.equal(saved.index.reference,"recorded");
  assert.equal(saved.receipt.state,"not_requested");
  assert.equal((await fetch(base+final.url+"/receipt.json")).status,404);
  assert.equal(saved.cleanup,"destroyed");
  assert.doesNotMatch(final.html,/Rate-card estimate/);
  const recorded = await (await fetch(base+"/t/"+liveTrialRecord)).text();
  assert.match(recorded,/Sandcovery sandbox.*Rate-card estimate \$0\.001488/);

  const capped = (await start()).at(-1);
  assert.equal(capped.url,"/t/"+liveTrialRecord);
  assert.match(capped.html,/Live runs are at their hourly limit/);
  assert.match(capped.html,/This is a recorded run/);
  assert.equal(runs,1);
  assert.equal(lookups,0);
});
