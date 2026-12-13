import { randomUUID, sign, type KeyObject } from "node:crypto";
import { canonical, difference, normalize, probeSucceeded, sameTarget, sha, type Tool, type TrialInput } from "./model.ts";
import { IndexClient, targets } from "./index-client.ts";
import type { EvidenceStore } from "./store.ts";
import type { FindResult } from "./index-client.ts";
import type { Offer } from "./offer.ts";
import type { Target } from "./model.ts";
import type { RunResult, Sandbox } from "./sandbox.ts";

export class ServiceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class SandboxLimit extends ServiceError {
  readonly reason: "hourly" | "concurrent";
  readonly retryAt: number;
  constructor(reason: SandboxLimit["reason"], retryAt: number) {
    super(429, reason === "hourly" ? "Trial limit reached." : "All trial slots are in use.");
    this.reason = reason;
    this.retryAt = retryAt;
  }
}
export const defaultSandboxHourlyCap = 6;
export const sandboxHourMs = 3600000;
export type AdmitSandbox = () => Promise<(() => Promise<void>) | undefined>;
const releaseSandbox = (release?: () => Promise<void>) =>
  release?.().catch(() => console.error("Could not release trial slot."));
type Options = {
  index: IndexClient; sandbox: Sandbox; store: EvidenceStore; maxRunning?: number; publicUrl: string; extraHosts: Set<string>;
  receiptKey?: KeyObject; receiptRequester?: string; submitReceipts?: boolean;
};
export type Sheet = Awaited<ReturnType<Core["execute"]>>;
export type Recheck = Awaited<ReturnType<Core["recheck"]>>;
export type Decision = { decision: "approve" | "reject"; at: string; hash: string | null; note: string; extraHosts?: string[] };
type ExecutionOptions = { recheck?: boolean; reviewerHosts?: string[]; admit?: AdmitSandbox; reference?: DemoPrior };
export type Pending = { name?: string; target?: Target; calls: TrialInput["calls"]; id: string; state: "running"; need?: string; candidateId: string; startedAt: string; workspaceId?: string;
  stages: { name: string; ms: number }[] };

type DemoPrior = {
  candidateId: string; target?: Target; surface?: { untrustedData: { tools: Tool[] } } | null;
  candidate: { untrustedData: { name?: string; handle?: string } };
  index: { observation?: { endpointId?: string; lastSeenAt?: string; untrustedData: { tools: Tool[] } } | null };
};
function setChanges(before?: string[] | null, after?: string[] | null) {
  if (!before || !after) return null;
  const previous = new Set(before);
  const observed = new Set(after);
  return {
    added: [...observed].filter(item => !previous.has(item)).sort(),
    removed: [...previous].filter(item => !observed.has(item)).sort(),
  };
}
function compareBehavior(pinned: Sheet, trial: Sheet, calls: TrialInput["calls"]) {
  const contacted = (sheet: Sheet) => sheet.network.items?.map(item => item.host);
  const refused = (sheet: Sheet) => {
    const report = sheet.network.refused;
    return report && !report.truncated ? report.items.map(item => item.host) : null;
  };
  const opened = (sheet: Sheet) => {
    const watch = sheet.files.planted;
    return watch?.complete ? watch.items.filter(item => item.opened).map(item => item.path) : null;
  };
  const status = (sheet: Sheet, position: number) => {
    const status = sheet.calls.items[position]?.status;
    if (!status || status === "tool_missing") return "unavailable";
    return probeSucceeded(status) ? "succeeded" : "failed";
  };
  return {
    hosts: setChanges(contacted(pinned), contacted(trial)),
    refusedHosts: setChanges(refused(pinned), refused(trial)),
    plantedFileOpens: setChanges(opened(pinned), opened(trial)),
    filesLeft: setChanges(pinned.files.added, trial.files.added),
    probes: calls.map((call, position) => ({ tool: call.tool, before: status(pinned, position), after: status(trial, position) })),
  };
}
export class Core {
  private readonly options: Options;
  private readonly running = new Map<string, Pending>();
  constructor(options: Options) { this.options = options; }
  archived(id: string) { return this.options.store.archived?.(id) ?? false; }
  get workspaceStore() { return this.options.store; }
  get applicationUrl() { return this.options.publicUrl; }
  recordedByAgent(id: string) { return this.options.store.recordedByAgent?.(id) ?? false; }
  find(need: string, limit: number, update?: (data: FindResult) => void) { return this.options.index.find(need, limit, update); }
  async list() {
    const sheets = (await this.options.store.recent<Sheet>(250)).sort((a,b) =>
      Number(this.archived(a.id)) - Number(this.archived(b.id)) || b.startedAt.localeCompare(a.startedAt));
    const declared = new Map<string, Sheet["candidate"]["untrustedData"]>();
    for (const sheet of sheets) {
      if (sheet.candidate.untrustedData.name && !declared.has(sheet.candidateId)) {
        declared.set(sheet.candidateId, sheet.candidate.untrustedData);
      }
    }
    const visible = sheets.filter(sheet => !sheet.workspaceId && sheet.cleanup !== "not_created" && sheet.timeline.sandboxMs > 0);
    const byId = new Map(visible.map(sheet => [sheet.id, sheet]));
    const recorded = (this.options.store.recordedRows?.() ?? []).flatMap(id => byId.get(id) ?? []);
    return [...visible.filter(sheet => !this.archived(sheet.id)).slice(0, 8 - recorded.length), ...recorded].map(sheet =>
      sheet.candidate.untrustedData.name || !declared.has(sheet.candidateId) ? sheet : {
        ...sheet, candidate: { untrustedData: declared.get(sheet.candidateId)! },
      });

  }
  async get(id: string) {
    const sheet = await this.options.store.get<Sheet>("sheet", id);
    if (!sheet) return this.running.get(id) ?? null;
    return { ...sheet, decision: await this.options.store.get<Decision>("decision", id) };
  }
  async decision(id: string) {
    const sheet = await this.options.store.get<Sheet>("sheet", id);
    if (!sheet && !this.running.has(id)) throw new ServiceError(404, "Trial not found.");
    return { id, decision: await this.options.store.get<Decision>("decision", id) };
  }
  async review(id: string, decision: Decision["decision"], note: string) {
    if (this.archived(id)) throw new ServiceError(409, "This recorded trial is read-only.");
    const sheet = await this.options.store.get<Sheet>("sheet", id);
    if (!sheet) throw new ServiceError(404, "Finished trial not found.");
    if (decision === "approve" && (!sheet.surface || sheet.failure || sheet.cleanup !== "destroyed")) {
      throw new ServiceError(409, "This trial has no completed surface to approve.");
    }
    const approvedHosts = sheet.workspaceId ? sheet.reviewerHosts ?? [] : sheet.extraHosts;
    const value: Decision = { decision, at: new Date().toISOString(),
      hash: decision === "approve" ? sheet.surface!.hash : null, note,
      ...(decision === "approve" && approvedHosts.length ? { extraHosts: approvedHosts } : {}) };
    if (!await this.options.store.put("decision", id, value)) throw new ServiceError(409, "This trial already has a decision.");
    return value;
  }
  async getRecheck(id: string) {
    return this.options.store.get<Recheck>("recheck", id);
  }
  async recheck(id: string, update?: (pending: Pending) => void, baseline?: Tool[], pinnedHosts?: string[], admit?: AdmitSandbox) {
    const pinned = await this.options.store.get<Sheet>("sheet", id);
    const decision = await this.options.store.get<Decision>("decision", id);
    if (!pinned?.target || decision?.decision !== "approve" || !decision.hash) {
      throw new ServiceError(404, "Pinned approval not found.");
    }
    const calls = pinned.requestedCalls ?? pinned.calls.items.map(call => ({ tool: call.tool, arguments: call.arguments ?? {} }));
    const approvedTools = baseline ?? pinned.surface!.untrustedData.tools;
    const approvedHash = sha(normalize(approvedTools));
    const { execution } = this.begin({
      candidateId: pinned.candidateId, target: pinned.target, need: pinned.need,
      extraHosts: pinnedHosts ? [] : (decision.extraHosts ?? pinned.extraHosts).filter(host => !pinned.reviewerHosts?.includes(host)), calls,
    }, true, current => update?.({ ...current, name: pinned.candidate.untrustedData.name }), false,
      { candidateId: pinned.candidateId, target: pinned.target, name: pinned.candidate.untrustedData.name ?? pinned.candidateId },
      pinned.workspaceId, approvedTools, { recheck: true, reviewerHosts: pinnedHosts ?? pinned.reviewerHosts, admit });
    const trial = await execution;
    const result = {
      trial, approvedHash, approvedTools,
      state: trial.surface
        ? (trial.surface.hash === approvedHash ? "matches" as const : "changed" as const) : "unavailable" as const,
      behavior: compareBehavior(pinned, trial, calls),
      indexChangesSinceApproval: trial.index.changeEvents?.filter(item => typeof item.at === "string" && item.at > decision.at) ?? null,
      historyLimit: "Wellknown returns at most the 500 most recent surface-change events.",
    };
    if (!this.archived(id)) await this.options.store.put("recheck", id, result);
    return result;
  }
  run(input: TrialInput, fresh?: boolean, background?: false): Promise<Sheet>;
  run(input: TrialInput, fresh: boolean, background: true): Promise<Pending>;
  async run(input: TrialInput, fresh = false, background = false) {
    const { pending, execution } = this.begin(input, fresh);
    if (background) {
      void execution.catch(() => console.error("Trial storage failed."));
      return pending;
    }
    return execution;
  }
  private activeCalls = 0;
  async defaultTarget(candidateId: string) {
    return targets(await this.options.index.details(candidateId))[0];
  }
  async gateway(request: Parameters<Sandbox["run"]>[0], admit?: AdmitSandbox) {
    this.reserve();
    this.activeCalls++;
    let release: Awaited<ReturnType<AdmitSandbox>> = undefined;
    try {
      release = await admit?.();
      return await this.options.sandbox.run(request);
    } finally {
      await releaseSandbox(release);
      this.activeCalls--;
    }
  }
  private reserve() {
    if (this.running.size + this.activeCalls >= (this.options.maxRunning ?? 3)) throw new SandboxLimit("concurrent", Date.now() + 5000);
  }
  checkServiceHosts(hosts: string[]) {
    if (hosts.some(host => !this.options.extraHosts.has(host))) {
      throw new ServiceError(403, "One or more extra hosts need service approval.");
    }
  }
  begin(input: TrialInput, fresh = false, update?: (pending: Pending) => void, preset = false, offered?: Offer,
    workspaceId?: string, expectedTools?: Tool[], options: ExecutionOptions = {}) {
    this.reserve();
    this.checkServiceHosts(input.extraHosts);
    if (options.reviewerHosts?.length) {
      if (!workspaceId || input.target?.kind !== "npm") throw new ServiceError(403, "Host approval requires an npm trial in a workspace.");
      const extraHosts = [...new Set([...input.extraHosts, ...options.reviewerHosts])];
      if (extraHosts.length > 8) throw new ServiceError(400, "A trial can allow up to eight extra hosts.");
      input = { ...input, extraHosts };
    }
    const id = randomUUID();
    const pending: Pending = { id, state: "running", candidateId: input.candidateId, need: input.need,
      startedAt: new Date().toISOString(), name: offered?.name, target: offered?.target ?? input.target, calls: input.calls, workspaceId, stages: [{ name: "index", ms: 0 }] };
    this.running.set(id, pending);
    update?.(pending);
    const execution = this.execute(input, pending, fresh, update, preset, offered, expectedTools, options).then(async sheet => {
      await this.options.store.put("sheet", id, sheet);
      return sheet;
    }).finally(() => this.running.delete(id));
    return { pending, execution };
  }
  async execute(input: TrialInput, pending: Pending, fresh: boolean, update?: (pending: Pending) => void, preset = false, offered?: Offer,
    expectedTools?: Tool[], { recheck = false, reviewerHosts, admit, reference }: ExecutionOptions = {}) {
    const started = performance.now();
    const index = offered && (reference || input.candidateId === "ag_probationdemo") ?
      { unavailable: [], requests: [] } as Awaited<ReturnType<IndexClient["details"]>> : await this.options.index.details(input.candidateId, fresh);
    const candidates = targets(index);
    const requested = input.target;
    const selected = requested ? candidates.find(candidate => sameTarget(candidate, requested)) : candidates[0];
    const previous = reference ?? (offered ? (await this.options.store.recent<DemoPrior>(250)).find(sheet =>
      sheet.candidateId === input.candidateId && sheet.target && sheet.surface) : undefined);
    const target = offered?.target ?? (fresh && input.target ? input.target : selected ? input.target ?? selected : undefined);
    let expected = expectedTools;
    if (!expected && target && input.calls.length && input.expectedHash) {
      // The full surface comes from a previous saved run for this exact target, never from agent-supplied schemas.
      const recent = await this.options.store.recent<Sheet>(250);
      expected = recent.find(sheet => (!pending.workspaceId || sheet.workspaceId === pending.workspaceId) && sheet.candidateId === input.candidateId &&
        canonical(sheet.target) === canonical(target) && sheet.surface && sheet.surface.hash === input.expectedHash)?.surface?.untrustedData.tools;
    }
    pending.name ??= index.record?.declared?.name ?? index.hit?.name ?? previous?.candidate.untrustedData.name;
    pending.target = target;
    const elapsed = () => Math.round(performance.now() - started);
    const sandboxStart = elapsed();
    const stage = (name: string, ms: number) => {
      pending.stages.push({ name, ms });
      update?.(pending);
    };
    let run: RunResult;
    const fail = !target ? { stage: "index", code: index.unavailable.length ? "target_unavailable" : "target_not_indexed" }
      : input.calls.length && !expected && !preset ? { stage: "probe", code: "prior_surface_required" } : null;
    if (fail || !target) {
      run = { probe: { failure: fail!, calls: [], timingsMs: {} }, cleanup: "not_created", ms: 0,
        networkMethod: "No sandbox ran." };
    } else {
      const release = await admit?.();
      try {
        run = await this.options.sandbox.run({ target, calls: input.calls, extraHosts: input.extraHosts, expectedTools: expected, preset },
          (name, ms) => stage(name, sandboxStart + ms));
        stage(run.cleanup === "destroyed" ? "destroyed" : "cleanup", sandboxStart + run.ms);
      } catch {
        run = { probe: { failure: { stage: "sandbox", code: "sandbox_unavailable" }, calls: [], timingsMs: {} },
          cleanup: "unknown", ms: 0, networkMethod: "No network report was available." };
      } finally { await releaseSandbox(release); }
    }
    const tools = run.probe.tools;
    const surface = tools ? {
      hash: sha(normalize(tools)), untrustedData: { tools },
      method: "MCP tools/list inside the sandbox. The hash sorts tools by name and hashes descriptions, schemas, titles and annotations.",
    } : null;
    const observation = index.observed ? {
      endpointId: index.observed.endpointId, lastSeenAt: index.observed.lastSeenAt, untrustedData: { tools: index.observed.tools },
    } : index.observed === undefined ? previous?.index.observation ?? null : null;
    const diff = observation && tools ? difference(observation.untrustedData.tools, tools) : null;
    const evidence = {
      id: pending.id, state: "finished" as const, publicUrl: this.options.publicUrl + "/t/" + pending.id,
      startedAt: pending.startedAt, finishedAt: new Date().toISOString(), candidateId: input.candidateId, need: input.need,
      ...(pending.workspaceId ? { workspaceId: pending.workspaceId } : {}),
      ...(input.calls.length ? { requestedCalls: input.calls } : {}),
      candidate: { untrustedData: { name: pending.name, handle: index.record?.handle ?? index.hit?.handle ?? previous?.candidate.untrustedData.handle } },
      target, extraHosts: input.extraHosts, ...(reviewerHosts?.length ? { reviewerHosts } : {}), provider: this.options.sandbox.name,
      providerFacts: run.providerFacts,
      surface, difference: diff, cleanup: run.cleanup,
      failure: run.probe.failure ?? (run.cleanup === "failed" ? { stage: "cleanup", code: "destroy_failed" } : null),
      index: {
        state: index.unavailable.length ? "incomplete" : "ok", unavailable: index.unavailable, requests: index.requests,
        observation,
        changeEvents: index.events ?? null,
        ...(reference ? { reference: "recorded" as const } : {}),
        method: reference ? "Saved Wellknown tool observation from the recorded trial." :
          "Wellknown record, status, tools and filtered history. A remote observation may describe a different surface from a local package.",
      },
      calls: { items: run.probe.calls.map((call, i) => ({ ...call, arguments: input.calls[i]?.arguments })), method: "Caller-selected MCP requests. Results are untrusted text or JSON. Response size is capped." },
      network: { items: run.network ?? null, method: run.networkMethod,
        refused: run.probe.refusedHosts ? { ...run.probe.refusedHosts,
          method: "Valid hostnames refused by the guest proxy, grouped by the active phase. Direct traffic rejected by the firewall is outside this view." }
          : target?.kind === "remote" ? null : undefined },
      files: { added: run.probe.files ?? null,
        planted: run.probe.plantedFiles ? { ...run.probe.plantedFiles,
          method: "Inotify reports opens and read events on two synthetic home files, without identifying the process or showing what it did with the content." } : undefined,
        method: "New surviving paths in the guest working directory. Dependency directories, cache paths, reads and transient writes are outside this view." },
      timeline: { stages: pending.stages, readyMs: run.readyMs === undefined ? undefined : sandboxStart + run.readyMs, measurementsMs: run.probe.timingsMs, sandboxMs: run.ms,
        elapsedMs: Math.round(performance.now() - started),
        method: "Client elapsed time and guest protocol timings. Package and initialization timings are combined for uvx." },
      untrustedData: { diagnostic: run.probe.diagnostic, installExitCode: run.probe.installExitCode,
        serverExitCode: run.probe.serverExitCode, storageBytesUsed: run.probe.storageBytesUsed },
    };
    return { ...evidence, receipt: reference ? { state: "not_requested" as const, stored: false } :
      recheck || input.candidateId === "ag_probationdemo"
      ? { state: "key_unavailable" as const, stored: false } : await this.receipt(evidence) };
  }
  private async receipt(evidence: {id: string; candidateId: string; startedAt: string; finishedAt: string;
    need?: string; surface: { hash: string } | null; failure: unknown; cleanup: RunResult["cleanup"]}) {
    if (!this.options.receiptKey) return { state: "key_unavailable" as const, stored: false };
    if (evidence.cleanup === "failed" || evidence.cleanup === "unknown") {
      return { state: "cleanup_unconfirmed" as const, stored: false };
    }
    const body = {
      version: "1", nonce: evidence.id,
      task: { description: "MCP tool trial", inputHash: sha(evidence.need ?? ""), outputHash: sha(evidence) },
      requester: this.options.receiptRequester ? { agentId: this.options.receiptRequester } : { name: "Trial service" },
      provider: { agentId: evidence.candidateId },
      timeline: { requestedAt: evidence.startedAt, completedAt: evidence.finishedAt },
      outcome: evidence.surface && !evidence.failure ? "completed" : "failed",
    };
    const hash = sha(body);
    const requesterSignature = sign(null, Buffer.from(hash, "ascii"), this.options.receiptKey).toString("base64url");
    const payload = { body, requesterSignature };
    const verificationStarted = performance.now();
    const requestVerification = () => this.options.index.request("/receipts/verify", payload, { authorized: false, deadline: 30_000 });
    const attempts = [await requestVerification()];
    const first = attempts[0];
    if (first.reason || first.status === 408 || first.status === 429 || (first.status ?? 0) >= 500) {
      attempts.push(await requestVerification());
    }
    const verification = attempts.at(-1)!;
    const verificationElapsedMs = Math.round(performance.now() - verificationStarted);
    const verified = verification.status === 200 && verification.value?.hash === hash &&
      verification.value?.requester?.verified === true;
    const submission = this.options.submitReceipts && verified
      ? await this.options.index.request("/receipts", payload) : undefined;
    const state = verified ? "verified" : verification.reason === "timeout" ? "verification_timeout" : "unverified";
    return { state, hash, signed: payload,
      stored: submission?.status === 200, verificationStatus: verification.status ?? null,
      verificationElapsedMs,
      verificationAttempts: attempts.map(attempt => ({ status: attempt.status ?? null, elapsedMs: attempt.elapsedMs, reason: attempt.reason ?? null })),
      submissionStatus: submission?.status ?? null, receiptId: submission?.value?.id ?? null,
      method: "Ed25519 signature over the ASCII hex SHA-256 of the canonical receipt. Wellknown checks the named requester's published key." };
  }
}
