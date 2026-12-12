import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { trialOffers } from "../src/offer.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Core } from "../src/core.ts";
import { handler } from "../src/http.ts";
import { IndexClient } from "../src/index-client.ts";
import { difference, normalize, probeSucceeded, sha, trialInput } from "../src/model.ts";
import type { Sandbox } from "../src/sandbox.ts";
import { FileStore } from "../src/store.ts";
import { sheetFragment } from "../src/ui.ts";

const candidateId = "ag_example1234";
const remote = "https://example.com/mcp";
const target = { kind: "remote" as const, url: remote };
const current = { name: "read", description: "read text", inputSchema: { type: "object" } };
const older = { ...current, description: "read HTML" };
const extra = { name: "lookup", inputSchema: { type: "object" } };
const bad = "<script>document.title='unsafe'</script>";

const hit = { id: candidateId, handle: "example", name: bad, primaryEndpointUrl: remote };
const indexHttp: typeof fetch = async (input, options) => {
  const path = new URL(String(input)).pathname;
  if (path.endsWith("/resolve")) return Response.json({ candidates: [hit] });
  if (path.endsWith("/tools")) return Response.json({ current: { tools: [older, extra], lastSeenAt: "2026-12-11T15:31:00.000Z" } });
  if (path.endsWith("/history")) return Response.json({ events: [{ at: "2099-01-01T00:00:00.000Z" }] });
  if (path.endsWith("/status")) return Response.json({ status: "live", endpoints: [{ url: remote }],
    reliability: { okCount: 12, probes: 13 } });
  if (path.endsWith("/receipts/verify")) {
    const { body } = JSON.parse(String(options?.body));
    assert.equal(options?.headers && "Authorization" in options.headers, false);
    return Response.json({ hash: sha(body), requester: { verified: false } });
  }
  if (path.includes("/receipts")) assert.fail("Receipt storage is disabled.");
  return Response.json({ handle: hit.handle, declared: { name: bad, endpoints: [{ url: remote }] } });
};

test("surface hash ignores tool and object key order; diff records changed fields", () => {
  assert.equal(sha(normalize([current, extra])), sha(normalize([extra, current])));
  assert.deepEqual(difference([older, extra], [current]), {
    indexedOnly: ["lookup"], trialOnly: [], changed: [{ name: "read", fields: ["description"] }],
  });
});

test("streams MCP through HTTP and shares a persistent sheet and human decision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-core-test-"));
  const store = new FileStore(dir);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let starts = 0;
  let returnedTools = [current];
  let failsInitialize = false;
  const sandbox: Sandbox = {
    name: "Test sandbox",
    async run(request, progress): ReturnType<Sandbox["run"]> {
      starts++;
      progress?.("sandbox_ready", 1);
      if (failsInitialize) {
        return { probe: { failure: { stage: "initialize", code: "authentication_required", status: 401 }, calls: [], timingsMs: {} },
          ms: 4, cleanup: "destroyed", networkMethod: "Test data." };
      }
      return {
        probe: { tools: returnedTools, calls: request.calls.map(call => ({
          tool: call.tool, status: "ok", ms: 3, untrustedData: { content: [{ text: bad }] },
        })), timingsMs: { initialize: 2, toolsList: 3 }, files: [] },
        ms: 4, cleanup: "destroyed", networkMethod: "Test data.", network: [{ host: "example.com", count: 1 }],
      };
    },
  };
  const index = new IndexClient({ http: indexHttp, key: "test-only-key" });
  const core = new Core({ sandbox, store, publicUrl: "https://trial.example.com", index, extraHosts: new Set(), receiptKey: privateKey });
  const sampleId = "ae00d99a-76b9-4d91-8c81-b1415a110ecc";
  const server = createServer(handler(core, { publicUrl: "https://trial.example.com", trialKey: "runner", reviewKey: "reviewer",
    sampleId, offerSecret: "test-offer", publicProbes: { [candidateId]: [{ tool: "read", arguments: { url: remote } }] },
    hourlyCap: 2, github: "https://github.com/example" }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const mcp = new Client({ name: "fixture-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer runner" } },
  });
  try {
    await mcp.connect(transport);
    assert.deepEqual((await mcp.listTools()).tools.map(item => item.name), ["find", "trial", "decision", "recheck", "evidence", "approved", "call"]);
    const response = await mcp.callTool({ name: "trial", arguments: { candidateId, target, need: "read text" } });
    const wrongEvidenceId = await mcp.callTool({ name: "evidence", arguments: { id: candidateId } });
    assert.equal(wrongEvidenceId.isError, true);
    assert.match((wrongEvidenceId.content as {text:string}[])[0].text,
      /evidence takes a trial id, the id at the end of a sheet address\. A candidate id starts a trial instead\./);
    const initial = JSON.parse((response.content as { text: string }[])[0].text);
    assert.equal(initial.difference.changed[0].name, "read");
    assert.equal(verify(null, Buffer.from(initial.receipt.hash, "ascii"), publicKey,
      Buffer.from(initial.receipt.signed.requesterSignature, "base64url")), true);
    const probe = await core.run(trialInput.parse({ candidateId, target, expectedHash: initial.surface.hash, calls: [{ tool:"read", arguments: {} }] }));
    assert.equal(probe.calls.items[0].status, "ok");
    assert.deepEqual(["ok","ok_output_omitted","ok_future","tool_error","rpc_error"].map(probeSucceeded),
      [true,true,true,false,false]);
    const indexedTools = [older, extra], trialTools = [current, extra];
    const preview = sheetFragment({ ...probe, decision:null,
      surface:{ ...probe.surface!, untrustedData:{tools:trialTools} },
      index:{ ...probe.index, observation:{untrustedData:{tools:indexedTools}} },
      difference:difference(indexedTools,trialTools),
      calls:{ ...probe.calls, items:[{ ...probe.calls.items[0], status:"ok_output_omitted", untrustedData:undefined,
        summary:{ bytes:21267, sha256:"a".repeat(64), preview:"Short preview" } }] },
    });
    assert.match(preview, /<span class="agrees">The probe call succeeded\.<\/span>.* returned 21 kB; the stored preview is shortened\./);
    assert.doesNotMatch(preview, /The probe call failed/);
    assert.match(preview, /Both list 2 tools under the same names; 1 has a different description or input schema\./);
    assert.match(preview, /Yes, changed<span class="sub">description<\/span>/);
    assert.match(preview, /Short preview<\/p><span class="sub">21267 bytes · sha256/);
    assert.match(preview, /Remote endpoint: no process ran in the sandbox/);
    const observedNpm = { ...probe, decision: null, target: { kind: "npm" as const, name: "example", version: "1.0.0" },
      network: { ...probe.network, refused: { items: [
        { host: "outside.example", stage: "initialize" }, { host: "outside.example", stage: "tools_list" },
      ], truncated: false, method: "Direct traffic rejected by the firewall is outside this view." } },
      files: { ...probe.files, planted: { complete: true, method: "Test data.",
        items: [{ path: ".env", opened: true, accessed: false }] } },
    };
    const observedHtml = sheetFragment(observedNpm);
    assert.match(observedHtml, /Tried to reach hosts outside the allowlist/);
    assert.match(observedHtml, /Opened a planted credential file/);
    assert.match(observedHtml, /Hosts refused/);
    assert.match(observedHtml, /outside\.example<\/td><td[^>]*>Initialize and tools\/list<\/td><td[^>]*>2<\/td>/);
    const legacy = sheetFragment({ ...observedNpm, network: { ...observedNpm.network, refused: undefined },
      files: { ...observedNpm.files, planted: undefined } });
    assert.doesNotMatch(legacy, /refused|planted credential/i);
    const clean = sheetFragment({ ...observedNpm, network: { ...observedNpm.network, refused: { ...observedNpm.network.refused, items: [] } },
      files: { ...observedNpm.files, planted: { ...observedNpm.files.planted, items: [] } } });
    assert.match(clean, /No refused connection attempts/);
    assert.match(clean, /Did not open the planted credential files/);
    assert.doesNotMatch(clean, /Hosts refused/);
    const workspaceSheet = { ...observedNpm, workspaceId:sampleId };
    const oneHost = sheetFragment(workspaceSheet,{canReview:true});
    assert.match(oneHost,/Allowing that host lets the server send anything it holds in the sandbox there\./);
    assert.match(oneHost,/Allow this host and run again/);
    const multipleHosts = sheetFragment({ ...workspaceSheet, network:{...workspaceSheet.network,
      refused:{...workspaceSheet.network.refused,items:[...workspaceSheet.network.refused.items,{host:"second.example",stage:"tools_list"}]} } },{canReview:true});
    assert.match(multipleHosts,/Allowing those hosts lets the server send anything it holds in the sandbox to them\./);
    assert.match(multipleHosts,/Allow these hosts and run again/);
    const listing = { ...workspaceSheet, calls:{...workspaceSheet.calls,items:[]} };
    assert.match(sheetFragment(listing,{canReview:true}),/Approve for this need/);
    assert.doesNotMatch(sheetFragment(listing,{canReview:true}),/Approval needs a trial with a probe call/);
    const withheld = sheetFragment({ ...listing, reviewerHosts:["outside.example"],
      failure:{stage:"probe",code:"surface_mismatch"} },{canReview:true});
    assert.match(withheld,/earlier probe call was not sent/);
    assert.match(withheld,/<p class="how">Approval needs a trial with a probe call\. Ask your agent to run the trial again\.<\/p>/);
    assert.doesNotMatch(withheld,/Approve for this need/);
    const path = base + "/t/" + probe.id;
    const reviewPage = await fetch(path);
    assert.equal(reviewPage.headers.get("Referrer-Policy"), "same-origin");
    await reviewPage.body?.cancel();
    const denied = await fetch(path + "/decision", { method: "POST", headers: { Authorization: "Bearer runner" }, body: "{}" });
    assert.equal(denied.status, 401);
    const post = (origin: string) => fetch(path + "/decision", {
      method: "POST", redirect: "manual",
      headers: { Authorization: "Basic " + Buffer.from("review:reviewer").toString("base64"), Origin: origin },
      body: new URLSearchParams({ decision: "approve" }),
    });
    assert.equal((await post("null")).status, 403);
    assert.deepEqual((await Promise.all([post("https://trial.example.com"), post("https://trial.example.com")]))
      .map(result => result.status).sort(), [303,409]);
    const html = await (await fetch(path)).text();
    assert.ok(html.includes("Approved through the review page"));
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(!html.includes("<script>"));
    const find = await (await fetch(base + "/api/find?need=read+text&stream=1")).text();
    assert.ok(find.includes("12 of 13"));
    const recheck = await core.recheck(probe.id);
    assert.equal(recheck.state, "matches");
    assert.equal(recheck.indexChangesSinceApproval?.length, 1);
    assert.equal(starts, 3);
    const matching = await (await fetch(path)).text();
    assert.match(matching, /<h2 id="decision">Decision<\/h2>/);
    assert.match(matching, /Still matches\..*The sandbox offered the same 1 tool as the pinned surface\./);
    returnedTools = [older, { ...current, name: "<added>" }];
    const changed = await core.recheck(probe.id);
    assert.equal(changed.state, "changed");
    assert.equal((await core.getRecheck(probe.id))?.trial.id, changed.trial.id);
    const changedSheet = await (await fetch(path)).text();
    assert.match(changedSheet, /Changed since approval\..*Added: <span class="quoted">&lt;added&gt;<\/span>\. Changed: <span class="quoted">read<\/span>\./);
    assert.doesNotMatch(changedSheet, /Still matches\.|Removed:/);
    failsInitialize = true;
    const failed = await core.recheck(probe.id);
    assert.equal(failed.state, "unavailable");
    assert.match(await (await fetch(path)).text(), /Recheck did not finish\.<\/span> Server answered 401 at initialize\./);
    const failedSheet = await (await fetch(base + "/t/" + failed.trial.id)).text();
    assert.match(failedSheet, /There is nothing for the person to decide on this trial\. Try another candidate from find\./);
    assert.doesNotMatch(failedSheet, /Approving pins this tool surface|form class="decision"/);
    const runFailed = await mcp.callTool({name:"trial",arguments:{candidateId,target}});
    const failedTrial = JSON.parse((runFailed.content as {text:string}[])[0].text);
    const failedTools = await Promise.all(["evidence","decision"].map(async name => {
      const reply = await mcp.callTool({name,arguments:{id:failedTrial.id}});
      return JSON.parse((reply.content as {text:string}[])[0].text);
    }));
    for (const value of [failedTrial,...failedTools]) {
      assert.equal(value.state,"could not be tried");
      assert.equal(value.failureMessage,"The server answered 401 at initialize, before listing tools.");
      assert.equal(value.next.message,"There is nothing for the person to decide on this trial. Try another candidate from find.");
      assert.doesNotMatch(JSON.stringify(value.next),/probe|inbox/i);
    }
    failsInitialize = false;
    returnedTools = [current];
    const offer = trialOffers("test-offer").sign({ candidateId, target, name: "Example", need: "read text" });
    const demo = () => fetch(base + "/api/demo", {
      method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ offer }),
    });
    const started = await demo();
    const frames = (await started.text()).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(frames[0].html.includes("Timeline"));
    assert.ok(frames.at(-1).html.includes("example.com/mcp"));
    assert.ok(frames.at(-1).url.startsWith("/t/"));
    const browserSheet = base + frames.at(-1).url;
    const id = new URL(browserSheet).pathname.split("/").at(-1);
    const cookies = started.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    assert.ok(cookies.every(cookie => cookie.includes("HttpOnly") && cookie.includes("SameSite=Lax") && cookie.includes(id!)));
    const cookie = cookies[0].split(";")[0];
    const visitor = { Cookie: cookie };
    const decisionEndpoint = base + "/api/trials/" + id + "/decision";
    const approve = (url: string, headers: Record<string,string>) => fetch(url, {
      method: "POST", redirect: "manual", headers, body: new URLSearchParams({ decision: "approve" }),
    });
    assert.match(await (await fetch(browserSheet)).text(), /The person who started this trial decides it/);
    assert.match(await (await fetch(browserSheet, { headers: visitor })).text(), /Approve for this need/);
    assert.equal((await approve(decisionEndpoint, {})).status, 401);
    assert.equal((await approve(base + "/api/trials/" + initial.id + "/decision", visitor)).status, 401);
    assert.equal((await approve(decisionEndpoint, visitor)).status, 303);
    assert.equal((await approve(decisionEndpoint, visitor)).status, 409);
    const reviewed = await (await fetch(browserSheet)).text();
    assert.match(reviewed, /Approved through the review page/);
    assert.doesNotMatch(reviewed, /Recheck now|form class="decision"/);
    const browserRecheck = base + "/api/trials/" + id + "/recheck?stream=1";
    assert.equal((await fetch(browserRecheck, { method: "POST" })).status, 401);
    const checked = await (await fetch(browserRecheck, { method: "POST", headers: visitor })).text();
    const finalRecheck = checked.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).at(-1);
    assert.equal(finalRecheck.recheck.state, "matches");
    assert.equal(finalRecheck.url, "/t/" + id + "#decision");
    assert.match(finalRecheck.html, /Still matches\..*The sandbox offered the same 1 tool/);
    const anonymousFind = await (await fetch(base + "/api/find?need=read+text&stream=1")).text();
    assert.ok(anonymousFind.includes("Run a trial") && anonymousFind.includes("candidates"));
    const forged = await fetch(base + "/api/demo", {
      method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ offer: "invalid" }),
    });
    assert.equal(forged.status,400);
    const capped = await (await demo()).text();
    assert.ok(capped.includes("The trial limit has been reached.") && capped.includes("/t/" + sampleId));
    assert.equal(starts, 8);
    const homepage = await (await fetch(base + "/")).text();
    assert.ok(homepage.includes('href="/#trials"') && homepage.includes('id="agent"'));
    assert.ok(homepage.includes('href="https://github.com/example"'));
  } finally {
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("receipt verification retries after cleanup and retains the attempt outcomes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-receipt-test-"));
  const { privateKey } = generateKeyPairSync("ed25519");
  let cleaned = false;
  const sandbox: Sandbox = {
    name: "Test sandbox",
    async run() {
      cleaned = true;
      return { cleanup: "destroyed", ms: 5, networkMethod: "Test data.",
        probe: { tools: [current], calls: [], timingsMs: {} } };
    },
  };
  const index = new IndexClient({ http: indexHttp });
  const request = index.request.bind(index);
  const replies: (boolean | "timeout")[] = [];
  index.request = async (path, payload, options) => {
    if (path !== "/receipts/verify") return request(path, payload, options);
    assert.ok(cleaned);
    assert.deepEqual(options, { authorized: false, deadline: 30_000 });
    const reply = replies.shift();
    assert.notEqual(reply, undefined);
    return reply === "timeout" ? { reason: "timeout", elapsedMs: 30_000 } :
      { status: 200, elapsedMs: 40, value: { hash: sha((payload as { body: unknown }).body), requester: { verified: reply } } };
  };
  const core = new Core({ index, sandbox, store: new FileStore(dir), publicUrl: "https://trial.example.com",
    extraHosts: new Set(), receiptKey: privateKey });
  const input = trialInput.parse({ candidateId, target });
  try {
    replies.push("timeout", true);
    const recovered = await core.run(input);
    assert.equal(recovered.receipt.state, "verified");
    assert.equal(recovered.receipt.verificationStatus, 200);
    assert.deepEqual(recovered.receipt.verificationAttempts, [
      { status: null, elapsedMs: 30_000, reason: "timeout" }, { status: 200, elapsedMs: 40, reason: null },
    ]);
    assert.equal(recovered.timeline.sandboxMs, 5);
    cleaned = false;
    replies.push("timeout", "timeout");
    const timedOut = await core.run(input);
    assert.equal(timedOut.receipt.state, "verification_timeout");
    assert.equal(timedOut.receipt.verificationStatus, null);
    assert.match(sheetFragment({ ...timedOut, decision: null }), /Signed\. Wellknown did not answer the verification request within 30 s\./);
    cleaned = false;
    replies.push(false);
    const rejected = await core.run(input);
    assert.equal(rejected.receipt.state, "unverified");
    assert.equal(rejected.receipt.verificationAttempts?.length, 1);
    assert.match(sheetFragment({ ...rejected, decision: null }), /signature not verified by Wellknown/);
    assert.deepEqual(replies, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("index deadlines distinguish a timeout from an empty search result", async () => {
  const calls: string[] = [];
  const http: typeof fetch = (input, options) => new Promise((_, reject) => {
    calls.push(new URL(String(input)).pathname);
    const timer = setTimeout(() => reject(new Error("Test deadline missed.")), 250);
    options?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(options.signal?.reason);
    }, { once: true });
  });
  const index = new IndexClient({ deadline: 15, http });
  const response = await index.find("read a PDF", 4);
  assert.equal(response.state, "index_timeout");
  assert.deepEqual(calls, ["/api/v1/resolve", "/api/v1/search"]);
  assert.deepEqual(response.candidates, []);
});

test("first discovery response renders while the second is pending and its merge survives a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(),"mcp-find-test-"));
  const store = new FileStore(dir);
  const calls: string[] = [];
  const second = { ...hit, id: "ag_example5678", name: "Preferred demo" };
  let resolveSearch!: (response: Response) => void;
  const search = new Promise<Response>(resolve => { resolveSearch = resolve; });
  const fakeIndex: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.endsWith("/resolve")) return Response.json({ candidates: [hit] });
    if (path.endsWith("/search")) return search;
    return indexHttp(input, options);
  };
  try {
    const index = new IndexClient({ store, http: fakeIndex, preferred: { "read text": [second.id] } });
    let first = "";
    let notify!: () => void;
    const event = new Promise<void>(resolve => { notify = resolve; });
    const pending = index.find("read text", 2, partial => {
      if (!first) { first = partial.candidates[0].id; notify(); }
    });
    await event;
    assert.equal(first, hit.id);
    assert.deepEqual(calls.slice(0,2), ["/api/v1/resolve", "/api/v1/search"]);
    resolveSearch(Response.json({ results: [hit, second], total: 2 }));
    const completed = await pending;
    assert.deepEqual(completed.candidates.map(row => row.id), [second.id, hit.id]);
    const silent: typeof fetch = (_input, options) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Test deadline missed.")), 300);
      options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal?.reason); }, { once: true });
    });
    const restored = await new IndexClient({ store: new FileStore(dir), http: silent, deadline: 15 }).find("read   text", 2);
    assert.equal(restored.state, "index_timeout");
    if (restored.state !== "index_timeout") assert.fail("Expected a saved answer.");
    assert.deepEqual(restored.lastSaved?.data.candidates.map(row => row.id), [second.id, hit.id]);
    assert.ok(restored.lastSaved?.at);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("find promotes observed tools, keeps the index order within groups, and requests one extra page",async () => {
  const records = Array.from({length:8},(_,i)=>({ ...hit,id:"ag_example916"+i }));
  const checks: URL[] = [];
  const fake: typeof fetch = async request => {
    const url = new URL(String(request));
    checks.push(url);
    if (url.pathname.endsWith("/resolve")) return Response.json({candidates:records.slice(0,4)});
    if (url.pathname.endsWith("/search")) {
      const offset = url.searchParams.get("offset");
      return Response.json({results:offset ? records.slice(4) : records.slice(0,4),total:records.length});
    }
    const entry = records.findIndex(record => url.pathname.includes(record.id));
    if (url.pathname.endsWith("/status")) {
      if (entry === 0 || entry === 3) return Response.json({toolSurface:null,observations:[{httpStatus:401}],
        endpoints:[{auth:{authRequired:true}}]});
      if ([1,4,5].includes(entry)) return Response.json({toolSurface:{toolCount:1},endpoints:[{auth:{authRequired:false}}]});
      return Response.json({toolSurface:null});
    }
    return Response.json({});
  };
  const response = await new IndexClient({http:fake}).find("read an RSS feed",6);
  assert.equal(response.state,"ok");
  assert.deepEqual(response.candidates.map(row=>row.id),[1,4,5,0,2,3].map(position=>records[position].id));
  assert.equal(response.candidates[0].indexObservation,"Index observed its tools without credentials.");
  assert.match(response.candidates[3].indexObservation,/authentication boundary.*401/);
  assert.doesNotMatch(JSON.stringify(response.candidates[3].untrustedData),/authentication boundary/);
  assert.equal(response.candidates[4].indexObservation,"Index has not observed this server’s tools.");
  assert.equal(response.credentialsNote,"Trials run without credentials.");
  assert.deepEqual(checks.filter(request=>request.pathname.endsWith("/search")).map(url=>url.searchParams.get("offset")),[null,"4"]);
  assert.ok(checks.length<=26);
});
