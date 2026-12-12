import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Core, ServiceError, type Sheet } from "./core.ts";
import { canonical, couldNotTry, difference, host, normalize, probeSucceeded, sameTarget, sha, sheetId, type ProbeResult, type Snapshot, type Target, type Tool, type TrialInput } from "./model.ts";
import type { Kind } from "./store.ts";
import type { remoteGateway } from "./remote-gateway.ts";
import type { Offer } from "./offer.ts";

export const legacyWorkspace = "00000000-0000-4000-8000-000000000001";
export const demoCandidate = "ag_probationdemo";
export const demoName = "Probation demonstration server";
export const demoTools: Tool[] = [{ name: "read", description: "Read the demonstration value.", inputSchema: { type: "object" } },
  { name: "status", description: "Read the demonstration status.", inputSchema: { type: "object" } }];

export function workspaceTokens(secret: string) {
  const issue = (role: "agent" | "reviewer", id: string) => {
    const prefix = role + "." + id;
    return prefix + "." + createHmac("sha256", secret).update("workspace:" + prefix).digest("base64url");
  };
  return {
    issue,
    read(role: "agent" | "reviewer", token?: string) {
      const [,id] = token?.split(".") ?? [];
      if (!sheetId.safeParse(id).success || id === legacyWorkspace || !token || Buffer.byteLength(token) !== issue(role,id).length) return;
      if (timingSafeEqual(Buffer.from(token!), Buffer.from(issue(role,id)))) return id;
    },
  };
}
export type Use = {
  at: string; tool: string; ms: number; checkMs?: number; status: string;
  source?: "review_page";
  refusal?: "held" | "not approved" | "stopped";
  location?: "service" | "sandbox";
  surface: "matches" | "changed" | "unavailable" | "unchecked"; forwarded: boolean;
  untrustedData: { arguments: Snapshot; result?: Snapshot };
};
type Surface = { hash: string; tools: Tool[] };
type Pin = Surface & { generation: string; extraHosts?: string[] };
type HostGrant = { hosts: string[] };
type Entry = {
  id: string; candidateId: string; target?: Sheet["target"]; name: string; at: string; startedAt: string;
  state: "waiting" | "in use" | "held" | "rejected" | "stopped";
  pin?: Pin; held?: Surface; uses: Use[];
  hasSurface: boolean; probed: boolean; probeStatus: string; failure: Sheet["failure"]; diagnostic?: string;
};
type Transition = { pin: Pin } | { stopped: true };
const trialLimit = 80;
const useLimit = 100;
const recordKey = (id: string, offset: number) => {
  const hex = sha([id,offset]);
  return [hex.slice(0,8),hex.slice(8,12),"4"+hex.slice(13,16),"a"+hex.slice(17,20),hex.slice(20,32)].join("-");
};
type Call = TrialInput["calls"][number];
const describe = (value: unknown): Snapshot => {
  const text = canonical(value);
  return { bytes: Buffer.byteLength(text), sha256: sha(value), preview: Array.from(text).slice(0,500).join("") };
};
const nextMessage = "Ask the person to decide in their Probation inbox. Give them the sheet address. Use through Probation is blocked until decision returns an approval.";
const probeMessage = "No probe call has run yet. Run a trial with probe calls for the task, so the person sees the server do the work before deciding.";
export function hostsForReview(sheet: Pick<Sheet, "calls" | "network"> & Partial<Sheet>) {
  if (!sheet.workspaceId || sheet.target?.kind !== "npm" || (!sheet.surface && (sheet.requestedCalls?.length || sheet.calls.items.length))) return [];
  return [...new Set(sheet.network.refused?.items.map(item => item.host).filter(name => host.safeParse(name).success))].slice(0,8);
}
const hostNames = (hosts: string[]) => hosts.map(host => JSON.stringify(host)).join(", ");
export function hostGrantChangedSurface(sheet: Pick<Sheet,"reviewerHosts"|"failure">) {
  return !!sheet.reviewerHosts?.length && sheet.failure?.code === "surface_mismatch";
}
const changedHostProbeMessage = "The tool list changed once the host was allowed, so the probe call was not sent. Run the trial again with expectedHash set to the new surface hash and probe calls that use the new tool names.";
export function failedProbeMessage(sheet: Pick<Sheet, "calls" | "network"> & Partial<Sheet>) {
  if (!sheet.calls.items.some(call => !probeSucceeded(call.status))) return;
  const hosts = [...new Set(sheet.network.refused?.items.map(item => item.host))];
  const allowed = hostsForReview(sheet);
  return hosts.length
    ? "A probe call failed, and the sandbox refused connections to " + hostNames(allowed.length ? allowed : hosts) +
      ". This server may need " + (allowed.length === 1 ? "that host" : "those hosts") + " to work. " + (allowed.length
        ? "The person can allow " + (allowed.length === 1 ? "it" : "them") + " from the sheet, and the trial then runs again. Until then, try another candidate from find."
        : "Try another candidate from find.")
    : "A probe call failed. Compare the arguments with the tool's input schema and run the trial again, or try another candidate from find.";
}
type BrowserTrial = { offer: Offer; update: NonNullable<Parameters<Core["begin"]>[2]> };
type TrialOptions = { browser?: BrowserTrial; once?: boolean };

export class Workspaces {
  private readonly core: Core;
  private readonly npmEnabled: boolean;
  private readonly remote?: ReturnType<typeof remoteGateway>;
  constructor(core: Core, npmEnabled = false, remote?: ReturnType<typeof remoteGateway>) {
    this.core = core; this.npmEnabled = npmEnabled; this.remote = remote;
  }
  private busy = new Set<string>();
  async locked<T>(id: string, run: () => Promise<T>) {
    if (this.busy.has(id)) throw new ServiceError(409, "This workspace is busy. Try again after its current request finishes.");
    this.busy.add(id);
    try { return await run(); } finally { this.busy.delete(id); }
  }
  private async records<T>(kind: Kind, id: string, limit: number) {
    const values: T[] = [];
    for (let offset = 0; offset < limit; offset++) {
      const value = await this.core.workspaceStore.get<T>(kind,recordKey(id,offset));
      if (!value) break;
      values.push(value);
    }
    return values;
  }
  private async append(kind: Kind, id: string, offset: number, limit: number, value: unknown) {
    for (; offset < limit; offset++) {
      const key = recordKey(id,offset);
      if (await this.core.workspaceStore.put(kind,key,value)) return key;
    }
    throw new ServiceError(429, "This workspace reached its record limit.");
  }
  async uses(id: string) {
    const starts = await this.records<Use>("use-start",id,useLimit);
    return Promise.all(starts.map(async (start,offset) =>
      await this.core.workspaceStore.get<Use>("use-end",recordKey(id,offset)) ?? start));
  }
  private async entry(id: string, trial: string): Promise<Entry | null> {
    const sheet = await this.core.get(trial);
    if (!sheet || sheet.workspaceId !== id || sheet.state !== "finished") return null;
    const attempted = sheet.calls.items.filter(call => call.attempted !== false && call.status !== "tool_missing");
    const probeStatus = attempted.length ? attempted.every(call => probeSucceeded(call.status)) ? "probe succeeded" : "probe failed"
      : sheet.requestedCalls?.length || sheet.calls.items.length ? "probe not sent" : "listing only";
    const entry: Entry = { id:trial, candidateId:sheet.candidateId, target:sheet.target,
      name:sheet.candidate.untrustedData.name ?? sheet.candidateId, at:sheet.finishedAt, startedAt:sheet.startedAt, state:"waiting", uses:[],
      hasSurface:!!sheet.surface, probed:sheet.calls.items.length > 0, probeStatus, failure:sheet.failure, diagnostic:sheet.untrustedData?.diagnostic };
    if (!sheet.decision) return entry;
    if (sheet.decision.decision === "reject") { entry.state = "rejected"; return entry; }
    if (!sheet.surface || sheet.decision.hash !== sheet.surface.hash) return entry;
    let pin: Pin = { generation: trial, hash:sheet.surface.hash, tools:sheet.surface.untrustedData.tools, extraHosts:sheet.decision.extraHosts ?? sheet.extraHosts };
    for (let depth = 0; depth < useLimit; depth++) {
      const store = this.core.workspaceStore;
      const next = await store.get<Transition>("switch",pin.generation);
      if (next && "stopped" in next) { entry.state = "stopped"; return entry; }
      if (next) { pin = next.pin; continue; }
      const held = await store.get<Surface>("hold",pin.generation);
      return { ...entry, state: held ? "held" : "in use", pin, held:held ?? undefined };
    }
    return entry;
  }
  private async trialIds(id: string) {
    const ids = await this.records<{id:string}>("workspace-trial",id,trialLimit);
    const old = await this.core.workspaceStore.get<{ trials?: Record<string, Entry> }>("workspace",id);
    return { slots: ids.length, ids: [...new Set([...ids.map(row => row.id),...Object.keys(old?.trials ?? {})])] };
  }
  async create() {
    return randomUUID();
  }
  async inbox(id: string) {
    const { ids } = await this.trialIds(id);
    const entries = await Promise.all(ids.map(async trial => {
      const [entry,uses] = await Promise.all([this.entry(id,trial),this.uses(trial)]);
      return entry && { ...entry, uses };
    }));
    return entries.filter(entry => entry !== null).sort((a,b) => b.at.localeCompare(a.at));
  }
  demoTarget(id: string) {
    return { kind: "remote" as const, url: this.core.applicationUrl + "/demo-mcp/" + id };
  }
  async flip(id: string) {
    return this.locked(id, async () => {
      await this.core.workspaceStore.put("demo-change",id,{ changed:true });
    });
  }
  async demoSurface(id: string) {
    return demoTools.slice(0, await this.core.workspaceStore.get("demo-change",id) ? 2 : 1);
  }
  private sameTarget(entry: Entry, input: TrialInput) {
    return input.target ? sameTarget(entry.target,input.target) : entry.candidateId === input.candidateId;
  }
  private grantKey(id: string, target: Target) {
    return target.kind === "npm" ? sha([id,target.kind,target.name,target.version]) : "";
  }
  private async saveTrial(id: string, slots: number, execution: Promise<Sheet>) {
    const sheet = await execution;
    await this.append("workspace-trial",id,slots,trialLimit,{id:sheet.id});
    return this.evidence(id, sheet.id);
  }
  async allowHosts(id: string, trial: string) {
    return this.locked(id, async () => {
      const sheet = await this.owned(id,trial);
      if (sheet.state !== "finished" || !sheet.target || this.core.archived(trial)) throw new ServiceError(404, "Trial not found in this workspace.");
      const hosts = hostsForReview(sheet);
      if (!hosts.length) throw new ServiceError(400, "This trial has no refused hosts to allow.");
      const { slots } = await this.trialIds(id);
      if (slots >= trialLimit) throw new ServiceError(429, "This workspace reached its trial limit.");
      const input: TrialInput = { candidateId:sheet.candidateId, target:sheet.target, need:sheet.need,
        calls:sheet.requestedCalls ?? sheet.calls.items.map(({tool,arguments:args}) => ({tool,arguments:args ?? {}})),
        extraHosts:sheet.extraHosts.filter(host => !sheet.reviewerHosts?.includes(host)) };
      this.core.checkServiceHosts(input.extraHosts);
      if (new Set([...input.extraHosts,...hosts]).size > 8) throw new ServiceError(400, "A trial can allow up to eight extra hosts.");
      const key = this.grantKey(id,sheet.target);
      const prior = await this.records<HostGrant>("host-grant",key,trialLimit);
      await this.append("host-grant",key,prior.length,trialLimit,{hosts});
      return this.saveTrial(id,slots,this.core.begin(input,false,undefined,false,undefined,id,
        sheet.surface?.untrustedData.tools,{reviewerHosts:hosts}).execution);
    });
  }
  async trial(id: string, input: TrialInput, {browser,once}: TrialOptions = {}) {
    return this.locked(id, async () => {
      this.core.checkServiceHosts(input.extraHosts);
      const { ids, slots } = await this.trialIds(id);
      const entries = (await Promise.all(ids.map(trial => this.entry(id,trial)))).filter(entry => entry !== null);
      const existing = once && entries.find(entry => entry.candidateId === input.candidateId);
      if (existing) return this.evidence(id,existing.id);
      const demo = input.candidateId === demoCandidate ? {
        candidateId: demoCandidate, name: demoName, target: this.demoTarget(id), need: input.need,
      } : undefined;
      const approved = entries.filter(entry => entry.state === "in use" && this.supports(entry.target));
      const selected = demo?.target ?? browser?.offer.target ?? input.target ??
        await this.core.defaultTarget(input.candidateId);
      const effective: TrialInput = { ...input,target:selected };
      const sameApproval = selected && approved.find(entry => this.sameTarget(entry,effective));
      if (sameApproval) return { state:"already approved" as const, id:sameApproval.id,
        message:"Use call with this id. Run recheck to compare the server again in a fresh sandbox." };
      if (entries.length >= trialLimit) throw new ServiceError(429, "This workspace reached its trial limit.");
      // An approval governs every invocation through Probation for this target, including probe requests.
      if (input.calls.length && entries.some(entry => entry.state !== "waiting" && entry.state !== "rejected" &&
        this.sameTarget(entry,effective))) {
        throw new ServiceError(409, "Use call for an approved server. Held and stopped servers cannot run probes.");
      }
      let expected: Tool[] | undefined;
      if (effective.calls.length && effective.expectedHash) {
        for (const prior of entries.filter(entry => this.sameTarget(entry,effective))) {
          const sheet = await this.core.get(prior.id);
          if (sheet?.state === "finished" && sheet.surface?.hash === effective.expectedHash) {
            expected = sheet.surface.untrustedData.tools;
            effective.target ??= sheet.target;
            break;
          }
        }
      }
      if (effective.calls.length && !expected && !browser) throw new ServiceError(409, "Run a listing trial of this target in the workspace before probing it.");
      if (effective.calls.length && entries.some(entry => entry.state !== "waiting" && entry.state !== "rejected" &&
        this.sameTarget(entry,effective))) throw new ServiceError(409, "Use call for this server through Probation.");
      const reviewerHosts = selected?.kind === "npm"
        ? (await this.records<HostGrant>("host-grant",this.grantKey(id,selected),trialLimit)).at(-1)?.hosts : undefined;
      return this.saveTrial(id,slots,this.core.begin(effective, false, browser?.update, !!browser && effective.calls.length > 0,
        browser?.offer ?? demo, id, expected, {reviewerHosts}).execution);
    });
  }
  async owned(id: string, trial: string) {
    const sheet = await this.core.get(trial);
    if (!sheet || sheet.workspaceId !== id) throw new ServiceError(404, "Trial not found in this workspace.");
    return sheet;
  }
  async evidence(id: string | undefined, trial: string) {
    const sheet = await this.core.get(trial);
    if (!sheet || (sheet.workspaceId && sheet.workspaceId !== legacyWorkspace && sheet.workspaceId !== id)) throw new ServiceError(404, "Trial not found.");
    if (!sheet.workspaceId || (sheet.workspaceId === legacyWorkspace && id !== legacyWorkspace)) return sheet;
    const [entry,use] = await Promise.all([this.entry(sheet.workspaceId,trial),this.uses(trial)]);
    return { ...sheet, use, workspaceState: entry?.state,
      ...(sheet.state === "finished" ? { next: sheet.failure && !sheet.surface ? couldNotTry(sheet.failure) :
        { sheetUrl: sheet.publicUrl, inboxUrl: this.core.applicationUrl + "/inbox",
        message: hostGrantChangedSurface(sheet) ? changedHostProbeMessage : failedProbeMessage(sheet) ?? (entry?.state === "in use" ? "Read decision, then use call through Probation for this approval." :
          entry?.state === "waiting" && sheet.calls.items.length === 0 ? probeMessage + " " + nextMessage : nextMessage) } } : {}) };
  }
  async decision(id: string | undefined, trial: string) {
    const sheet = await this.evidence(id,trial);
    if (sheet.state === "finished" && sheet.failure && !sheet.surface) {
      const next = couldNotTry(sheet.failure);
      return { id:trial, decision:null, ...next, next };
    }
    if (!("workspaceState" in sheet)) return this.core.decision(trial);
    const entry = await this.entry(id!,trial);
    const value = await this.core.decision(trial);
    return { id: trial, decision: entry?.state === "in use" && entry.pin && value.decision
      ? { ...value.decision, hash: entry.pin.hash }
      : entry?.state === "rejected" ? value.decision : null, state: entry?.state, next: sheet.next };
  }
  async review(id: string, trial: string, decision: "approve" | "reject", note: string) {
    return this.locked(id, async () => {
      const sheet = await this.owned(id, trial);
      const entry = await this.entry(id,trial);
      if (!entry || entry.state !== "waiting" || sheet.state !== "finished") throw new ServiceError(409, "This trial is no longer awaiting a decision.");
      if (decision === "approve" && (await this.inbox(id)).some(row => row.id !== trial &&
          ["in use","held","stopped"].includes(row.state) && canonical(row.target) === canonical(entry.target))) {
        throw new ServiceError(409, "Review the existing approval in your inbox.");
      }
      return this.core.review(trial, decision, note);
    });
  }
  async reviewHold(id: string, trial: string, action: "approve" | "stop", hash: string) {
    return this.locked(id, async () => {
      const entry = await this.entry(id,trial);
      if (entry?.state !== "held" || !entry.pin || !entry.held || entry.held.hash !== hash)
        throw new ServiceError(409, "Open the current held surface in your inbox.");
      const next: Transition = action === "approve" ? { pin:{ ...entry.held, generation: randomUUID(), extraHosts:entry.pin.extraHosts } } : {stopped:true};
      if (!await this.core.workspaceStore.put("switch",entry.pin.generation,next))
        throw new ServiceError(409, "This surface already has a decision.");
    });
  }
  async recheck(id: string | undefined, trial: string, progress?: Parameters<Core["recheck"]>[1]) {
    const sheet = await this.evidence(id,trial);
    if (!sheet.workspaceId) return this.core.recheck(trial,progress);
    return this.locked(sheet.workspaceId, async () => {
      if (id !== sheet.workspaceId) throw new ServiceError(404, "Trial not found in this workspace.");
      const entry = await this.entry(sheet.workspaceId!,trial);
      if (entry?.state !== "in use" || !entry.pin) throw new ServiceError(409, "This server needs approval in the Probation inbox.");
      return this.core.recheck(trial,progress,entry.pin.tools);
    });
  }
  async approved(id: string) {
    const servers = (await this.inbox(id)).flatMap(entry => {
      if (entry.state !== "in use" || !entry.pin?.tools.length || !this.supports(entry.target)) return [];
      const {hash,tools} = entry.pin;
      return [{ id:entry.id, name:entry.name, hash, untrustedData:{tools},
        callExample:{id:entry.id, tool:tools[0].name, arguments:{}} }];
    });
    return { servers, message:servers.length ?
      "These servers are approved for this workspace. Use call with an entry's id, a tool name and arguments. No new trial is needed." :
      "Nothing is approved yet. Use find and trial." };
  }
  private supports(target: Entry["target"]) {
    return target?.kind === "remote" || (this.npmEnabled && target?.kind === "npm");
  }
  async callTools(id: string, trial: string) {
    const entry = await this.entry(id,trial);
    if (entry?.state !== "in use" || !entry.pin || !this.supports(entry.target)) return [];
    return entry.pin.tools;
  }
  async call(id: string, trial: string, call: Call, source?: Use["source"]) {
    return this.locked(id, async () => {
      const sheet = await this.owned(id,trial);
      const entry = await this.entry(id,trial);
      if (!entry) throw new ServiceError(404, "Trial not found in this workspace.");
      const uses = await this.uses(trial);
      const outstanding = uses.at(-1);
      if (outstanding?.status === "pending" && Date.now() - Date.parse(outstanding.at) < 300000)
        throw new ServiceError(409, "A call is already in progress for this trial.");
      const start = performance.now();
      const use: Use = { at: new Date().toISOString(), tool: call.tool, ms: 0, status: "refused", source,
        surface: "unchecked", forwarded: false, untrustedData: { arguments: describe(call.arguments) } };
      // Publish the attempted operation before sending the call so an interrupted run has a record.
      use.status = "pending";
      const event = await this.append("use-start",trial,uses.length,useLimit,use);
      let result: ProbeResult["calls"][number] | undefined;
      let changes: ReturnType<typeof difference> | undefined;
      let reason: string | undefined;
      try {
        if (entry.state !== "in use" || !entry.pin) {
          use.refusal = entry.state === "held" ? "held" : entry.state === "stopped" ? "stopped" : "not approved";
          reason = entry.state === "waiting" ? nextMessage : entry.state === "held" ?
            "The surface is held. Ask the person to review it in their Probation inbox." : "The person declined or stopped this server.";
        } else if (!entry.target || !this.supports(entry.target)) {
          reason = "Use through Probation is limited to remote endpoints.";
        } else if (sheet.state !== "finished" || !entry.pin.tools.some(tool => tool.name === call.tool)) {
          reason = "The requested tool is absent from the pinned surface.";
        } else {
          use.surface = "unavailable";
          const checkStart = performance.now();
          const direct = entry.target.kind === "remote" ? this.remote : undefined;
          use.location = direct ? "service" : "sandbox";
          let probe: ProbeResult;
          let sandboxComplete = true;
          if (direct && entry.target.kind === "remote") probe = await direct(entry.target.url,entry.pin.hash,call);
          else {
            const run = await this.core.gateway({ target: entry.target, calls: [call], extraHosts: entry.pin.extraHosts ?? sheet.extraHosts,
              expectedTools: entry.pin.tools });
            probe = run.probe;
            sandboxComplete = run.cleanup === "destroyed";
          }
          use.checkMs = Math.round(performance.now() - checkStart);
          const tools = probe.tools;
          result = probe.calls[0];
          use.forwarded = result?.attempted ?? (result !== undefined && result.status !== "tool_missing");
          if (tools && sha(normalize(tools)) !== entry.pin.hash) {
            use.surface = "changed";
            changes = difference(entry.pin.tools,tools);
            const hold = { hash: sha(normalize(tools)), tools };
            await this.core.workspaceStore.put("hold",entry.pin.generation,hold);
            entry.state = "held";
            entry.held = await this.core.workspaceStore.get<Surface>("hold",entry.pin.generation) ?? hold;
            reason = "The surface changed. Ask the person to review it in their Probation inbox.";
          } else if (tools) {
            use.surface = "matches";
            if (!result || !sandboxComplete) reason = "The gateway did not complete the request.";
          } else {
            reason = "The gateway could not check the pinned surface.";
          }
        }
        use.status = reason ? "refused" : result?.status ?? "refused";
        if (result && (result.summary || result.untrustedData !== undefined))
          use.untrustedData.result = result.summary ?? describe(result.untrustedData);
      } catch (error) {
        use.status = "unavailable";
        reason = error instanceof ServiceError ? error.message : "The gateway did not complete the request.";
      }
      use.ms = Math.round(performance.now() - start);
      await this.core.workspaceStore.put("use-end",event,use);
      return { status: use.status, reason, changes: changes && { untrustedData: changes },
        check: { surface: use.surface, forwarded: use.forwarded, ms: use.ms, location: use.location,
          checkMs: use.checkMs, sandboxMs: use.location === "sandbox" ? use.checkMs : undefined, toolMs: result?.ms },
        untrustedData: reason ? undefined : result?.untrustedData };
    });
  }
}

export function agentTrial(sheet: Awaited<ReturnType<Workspaces["trial"]>>) {
  if (sheet.state !== "finished" || !sheet.failure || sheet.surface) return sheet;
  const next = couldNotTry(sheet.failure);
  return { ...sheet, ...next, workspaceState:next.state, next };
}
