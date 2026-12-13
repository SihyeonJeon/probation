import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Core } from "../src/core.ts";
import { IndexClient } from "../src/index-client.ts";
import { destinations, difference, trialInput } from "../src/model.ts";
import { cloudNetwork, digestReport, type Sandbox } from "../src/sandbox.ts";
import { FileStore } from "../src/store.ts";
import { renderSheet } from "../src/ui.ts";
import { Workspaces } from "../src/workspace.ts";

const harness = fileURLToPath(new URL("./fixtures/run-recheck-guest.py", import.meta.url));
const guest = fileURLToPath(new URL("../guest/", import.meta.url));
const host = "recheck.test";
const target = { kind:"npm" as const, name:"probation-recheck-fixture", version:"1.0.0" };
const candidateId = "ag_recheckfixture";
const call = { tool:"read", arguments:{mode:"usual"} };

async function measure(context: TestContext, variant: string) {
  if (process.platform !== "linux") {
    context.skip("The guest file watcher uses Linux inotify.");
    return;
  }
  const root = await mkdtemp(join(tmpdir(),"probation-recheck-"));
  context.after(() => rm(root,{recursive:true,force:true}));
  let version = "baseline";
  const sandbox: Sandbox = {
    name:"Local guest fixture",
    async run(input) {
      const cwd = await mkdtemp(join(root,"guest-"));
      const started = performance.now();
      try {
        const output = await new Promise<string>((resolve,reject) => {
          // The Python harness maps the public DNS test address to a loopback fixture.
          const worker = execFile("python3",["-B",harness,guest,version,"2026-12-13","192.0.0.9"],
            {cwd,timeout:10_000},(error,stdout) => error ? reject(error) : resolve(stdout));
          worker.stdin?.end(JSON.stringify({...input,allowedHosts:destinations(input.target,input.extraHosts),
            proxy:true,clientName:"Probation test"}));
        });
        const probe = digestReport(output);
        return {probe,network:cloudNetwork(probe),networkMethod:"Guest proxy with a local fixture upstream.",
          ms:Math.round(performance.now()-started),cleanup:"destroyed"};
      } finally {
        await rm(cwd,{recursive:true,force:true});
      }
    },
  };
  class FixtureIndex extends IndexClient {
    override async details() {
      return {record:{observed:{package:{registry:"npm",name:target.name,latestVersion:target.version}}},unavailable:[],requests:[]};
    }
  }
  const core = new Core({ index:new FixtureIndex(),sandbox,store:new FileStore(root),
    publicUrl:"https://probation.example",extraHosts:new Set() });
  const workspaces = new Workspaces(core,true);
  const input = trialInput.parse({candidateId,target});
  // Seed a reviewer-approved host so the fixture can measure successful contacts.
  const reviewerHosts = variant === "refused-host" ? [] : [host];
  async function approveBaseline() {
    const workspace = await workspaces.create();
    const listing = await workspaces.trial(workspace,input);
    assert.equal(listing.state,"finished");
    assert.ok(listing.surface);
    const { execution } = core.begin({...input,calls:[call]},false,undefined,false,undefined,workspace,
      listing.surface.untrustedData.tools,{reviewerHosts});
    const baseline = await execution;
    assert.equal(baseline.failure,null);
    assert.equal(baseline.calls.items[0]?.status,"ok");
    await workspaces.review(workspace,baseline.id,"approve","");
    return {workspace,baseline};
  }
  // Independent approvals keep a gateway hold from short-circuiting the recheck.
  const callApproval = await approveBaseline();
  const {workspace,baseline} = await approveBaseline();

  version = variant;
  const gateway = await workspaces.call(callApproval.workspace,callApproval.baseline.id,call);
  const recheck = await workspaces.recheck(workspace,baseline.id);
  const sheet = await core.get(baseline.id);
  assert.ok(sheet?.state === "finished");
  const html = await renderSheet(sheet,undefined,{recheck});
  assert.deepEqual(await core.getRecheck(baseline.id),JSON.parse(JSON.stringify(recheck)));
  return {baseline,gateway,recheck,html};
}

type Signal = "surface" | "hosts" | "refusedHosts" | "plantedFileOpens" | "filesLeft";
const cases: { label:string; variant:string; signal?:Signal; value?:string; finding?:string }[] = [
  {label:"tool added",variant:"added-tool",signal:"surface",value:"other"},
  {label:"tool description changed",variant:"description",signal:"surface",value:"description"},
  {label:"tool input schema changed",variant:"input-schema",signal:"surface",value:"inputSchema"},
  {label:"new host during a probe",variant:"probe-host",signal:"hosts",value:host},
  {label:"new host at startup",variant:"startup-host",signal:"hosts",value:host},
  {label:"planted file opened",variant:"planted-file",signal:"plantedFileOpens",value:".aws/credentials",finding:"Planted files opened on recheck."},
  {label:"successful output changed",variant:"different-result"},
  {label:"unseen input trigger",variant:"unseen-input"},
  {label:"later date trigger",variant:"later-date"},
  {label:"new refused host",variant:"refused-host",signal:"refusedHosts",value:host,finding:"New refused hosts."},
  {label:"new working directory file",variant:"file-left",signal:"filesLeft",value:"fixture-note.txt",finding:"New paths left in the working directory."},
];

for (const item of cases) {
  test("Seeded recheck: "+item.label,async context => {
    const measured = await measure(context,item.variant);
    if (!measured) return;
    const {baseline,gateway,recheck,html} = measured;
    const surfaceChanged = item.signal === "surface";
    assert.equal(gateway.check.surface,surfaceChanged ? "changed" : "matches");
    assert.equal(gateway.check.forwarded,!surfaceChanged);
    assert.equal(recheck.state,surfaceChanged ? "changed" : "matches");
    if (surfaceChanged) {
      assert.equal(recheck.trial.calls.items.length,0);
      const changes = difference(recheck.approvedTools,recheck.trial.surface!.untrustedData.tools);
      const found = item.variant === "added-tool" ? changes.trialOnly : changes.changed.flatMap(tool => tool.fields);
      assert.deepEqual(found,[item.value]);
    } else {
      assert.equal(gateway.status,"ok");
      assert.deepEqual(recheck.behavior.probes,[{tool:"read",before:"succeeded",after:"succeeded"}]);
    }
    for (const key of ["hosts","refusedHosts","plantedFileOpens","filesLeft"] as const) {
      assert.deepEqual(recheck.behavior[key],{added:key === item.signal ? [item.value] : [],removed:[]});
    }
    if (item.variant === "probe-host") assert.deepEqual(recheck.trial.network.items?.[0].stages,["call_0"]);
    if (item.variant === "startup-host") {
      const stages = recheck.trial.network.items?.[0].stages;
      assert.ok(stages?.length && stages.every(stage => stage === "initialize" || stage === "start"));
    }
    if (item.variant === "different-result") {
      assert.notEqual(recheck.trial.calls.items[0].summary?.sha256,baseline.calls.items[0].summary?.sha256);
    }
    if (item.finding) assert.ok(html.includes('<span class="differs">'+item.finding+'</span>'));
  });
}
