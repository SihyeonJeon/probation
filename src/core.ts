import { randomUUID, sign, type KeyObject } from "node:crypto";
import { canonical, difference, normalize, sha, type Tool, type TrialInput } from "./model.ts";
import { IndexClient, targets } from "./index-client.ts";
import type { RunResult, Sandbox } from "./sandbox.ts";

export class ServiceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
type Store = {
  get<T>(kind: "sheet" | "decision", id: string): Promise<T | null>;
  put(kind: "sheet" | "decision", id: string, value: unknown): Promise<boolean>;
  recent<T>(limit?: number): Promise<NonNullable<T>[]>;
};
type Options = {
  index: IndexClient; sandbox: Sandbox; store: Store; publicUrl: string; extraHosts: Set<string>;
  receiptKey?: KeyObject; receiptRequester?: string; submitReceipts?: boolean;
};
export type Sheet = Awaited<ReturnType<Core["execute"]>>;
export type Decision = { decision: "approve" | "reject"; at: string; hash: string | null; note: string };
type Pending = { id: string; state: "running"; need?: string; candidateId: string; startedAt: string;
  stages: { name: string; ms: number }[] };

export class Core {
  private readonly options: Options;
  private readonly running = new Map<string, Pending>();
  constructor(options: Options) { this.options = options; }
  find(need: string, limit: number) { return this.options.index.find(need, limit); }
  async list() { return this.options.store.recent<Sheet>(); }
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
    const sheet = await this.options.store.get<Sheet>("sheet", id);
    if (!sheet) throw new ServiceError(404, "Finished trial not found.");
    if (decision === "approve" && (!sheet.surface || sheet.failure || sheet.cleanup !== "destroyed")) {
      throw new ServiceError(409, "This trial has no completed surface to approve.");
    }
    const value: Decision = { decision, at: new Date().toISOString(),
      hash: decision === "approve" ? sheet.surface!.hash : null, note };
    if (!await this.options.store.put("decision", id, value)) throw new ServiceError(409, "This trial already has a decision.");
    return value;
  }
  async recheck(id: string) {
    const pinned = await this.options.store.get<Sheet>("sheet", id);
    const decision = await this.options.store.get<Decision>("decision", id);
    if (!pinned?.target || decision?.decision !== "approve" || !decision.hash) {
      throw new ServiceError(404, "Pinned approval not found.");
    }
    const trial = await this.run({
      candidateId: pinned.candidateId, target: pinned.target, need: pinned.need,
      extraHosts: pinned.extraHosts, calls: [],
    }, true);
    return {
      trial, approvedHash: decision.hash,
      state: trial.surface ? (trial.surface.hash === decision.hash ? "matches" : "changed") : "unavailable",
      indexChangesSinceApproval: trial.index.changeEvents?.filter(item => typeof item.at === "string" && item.at > decision.at) ?? null,
      historyLimit: "Wellknown returns at most the 500 most recent surface-change events.",
    };
  }
  run(input: TrialInput, fresh?: boolean, background?: false): Promise<Sheet>;
  run(input: TrialInput, fresh: boolean, background: true): Promise<Pending>;
  async run(input: TrialInput, fresh = false, background = false) {
    if (this.running.size >= 1) throw new ServiceError(429, "A trial is already running.");
    if (input.extraHosts.some(host => !this.options.extraHosts.has(host))) {
      throw new ServiceError(403, "One or more extra hosts need service approval.");
    }
    const id = randomUUID();
    const pending: Pending = { id, state: "running", candidateId: input.candidateId, need: input.need,
      startedAt: new Date().toISOString(), stages: [] };
    this.running.set(id, pending);
    const execution = this.execute(input, pending, fresh).then(async sheet => {
      await this.options.store.put("sheet", id, sheet);
      return sheet;
    }).finally(() => this.running.delete(id));
    if (background) {
      void execution.catch(() => console.error("Trial storage failed."));
      return pending;
    }
    return execution;
  }
  async execute(input: TrialInput, pending: Pending, fresh: boolean) {
    const started = performance.now();
    const index = await this.options.index.details(input.candidateId, fresh);
    const candidates = targets(index);
    const selected = input.target
      ? candidates.find(candidate => {
          if (candidate.kind !== input.target?.kind) return false;
          if (candidate.kind === "remote") return input.target.kind === "remote" && candidate.url === input.target.url;
          return input.target.kind !== "remote" && candidate.name === input.target.name && candidate.version === input.target.version;
        })
      : candidates[0];
    const target = fresh && input.target ? input.target : selected ? input.target ?? selected : undefined;
    let expected: Tool[] | undefined;
    if (target && input.calls.length && input.expectedHash) {
      // The full surface comes from a previous saved run for this exact target, never from agent-supplied schemas.
      const recent = await this.options.store.recent<Sheet>(250);
      expected = recent.find(sheet => sheet.candidateId === input.candidateId &&
        canonical(sheet.target) === canonical(target) && sheet.surface?.hash === input.expectedHash)?.surface?.untrustedData.tools;
    }
    let run: RunResult;
    const fail = !target ? { stage: "index", code: index.unavailable.length ? "target_unavailable" : "target_not_indexed" }
      : input.calls.length && !expected ? { stage: "probe", code: "prior_surface_required" } : null;
    if (fail || !target) {
      run = { probe: { failure: fail!, calls: [], timingsMs: {} }, cleanup: "not_created", ms: 0,
        networkMethod: "No sandbox ran." };
    } else {
      try {
        run = await this.options.sandbox.run({ target, calls: input.calls, extraHosts: input.extraHosts, expectedTools: expected },
          (name, ms) => pending.stages.push({ name, ms }));
      } catch {
        run = { probe: { failure: { stage: "sandbox", code: "sandbox_unavailable" }, calls: [], timingsMs: {} },
          cleanup: "unknown", ms: 0, networkMethod: "No network report was available." };
      }
    }
    const tools = run.probe.tools;
    const surface = tools ? {
      hash: sha(normalize(tools)), untrustedData: { tools },
      method: "MCP tools/list inside the sandbox. The hash sorts tools by name and hashes descriptions, schemas, titles and annotations.",
    } : null;
    const diff = index.observed?.tools && tools ? difference(index.observed.tools, tools) : null;
    const evidence = {
      id: pending.id, state: "finished" as const, publicUrl: this.options.publicUrl + "/t/" + pending.id,
      startedAt: pending.startedAt, finishedAt: new Date().toISOString(), candidateId: input.candidateId, need: input.need,
      candidate: { untrustedData: { name: index.record?.declared?.name, handle: index.record?.handle } },
      target, extraHosts: input.extraHosts, provider: this.options.sandbox.name,
      providerFacts: run.providerFacts,
      surface, difference: diff, cleanup: run.cleanup,
      failure: run.probe.failure ?? (run.cleanup === "failed" ? { stage: "cleanup", code: "destroy_failed" } : null),
      index: {
        state: index.unavailable.length ? "incomplete" : "ok", unavailable: index.unavailable, requests: index.requests,
        observation: index.observed ? {
          endpointId: index.observed.endpointId, lastSeenAt: index.observed.lastSeenAt,
          untrustedData: { tools: index.observed.tools },
        } : null,
        changeEvents: index.events ?? null,
        method: "Wellknown record, status, tools and filtered history. A remote observation may describe a different surface from a local package.",
      },
      calls: { items: run.probe.calls, method: "Caller-selected MCP requests. Results are untrusted text or JSON. Response size is capped." },
      network: { items: run.network ?? null, method: run.networkMethod },
      files: { added: run.probe.files ?? null,
        method: "New surviving paths in the guest working directory. Dependency directories, cache paths, reads and transient writes are outside this view." },
      timeline: { stages: pending.stages, readyMs: run.readyMs, measurementsMs: run.probe.timingsMs, sandboxMs: run.ms,
        elapsedMs: Math.round(performance.now() - started),
        method: "Client elapsed time and guest protocol timings. Package and initialization timings are combined for uvx." },
      untrustedData: { diagnostic: run.probe.diagnostic },
    };
    return { ...evidence, receipt: await this.receipt(evidence) };
  }
  private async receipt(evidence: {id: string; candidateId: string; startedAt: string; finishedAt: string;
    need?: string; surface: { hash: string } | null; failure: unknown}) {
    if (!this.options.receiptKey) return { state: "key_unavailable" as const, stored: false };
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
    const verification = await this.options.index.request("/receipts/verify", payload, { authorized: false });
    const verified = verification.status === 200 && verification.value?.hash === hash &&
      verification.value?.requester?.verified === true;
    const submission = this.options.submitReceipts && verified
      ? await this.options.index.request("/receipts", payload) : undefined;
    return { state: verified ? "verified" as const : "unverified" as const, hash, signed: payload,
      stored: submission?.status === 200, verificationStatus: verification.status ?? null,
      submissionStatus: submission?.status ?? null, receiptId: submission?.value?.id ?? null,
      method: "Ed25519 signature over the ASCII hex SHA-256 of the canonical receipt. Wellknown checks the named requester's published key." };
  }
}
