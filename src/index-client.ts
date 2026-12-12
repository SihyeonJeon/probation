import { id, target, type Target, type Tool } from "./model.ts";

import { sha } from "./model.ts";
import type { EvidenceStore } from "./store.ts";

type Json = Record<string, any>;
type Response = { value?: Json; status?: number; reason?: "timeout" | "unavailable"; elapsedMs: number };
export type Indexed = {
  record?: Json; status?: Json; observed?: { tools: Tool[]; endpointId?: string; lastSeenAt?: string } | null;
  events?: Json[]; unavailable: string[]; hit?: Json; requests: { path: string; ms: number; state: string }[];
};

export class IndexClient {
  private readonly hits = new Map<string, Json>();
  private readonly discoveries = new Map<string, { listeners: Set<(data: FindResult) => void>; latest?: FindResult; done: Promise<FindResponse> }>();
  private readonly store?: EvidenceStore;
  private readonly findDeadline: number;
  private readonly preferred: Record<string, string[]>;
  private readonly cache = new Map<string, { until: number; response: Response }>();
  private readonly inFlight = new Map<string, Promise<Response>>();
  private readonly base: string;
  private readonly key?: string;
  private readonly deadline: number;
  private readonly http: typeof fetch;
  constructor(options: { base?: string; key?: string; deadline?: number; findDeadline?: number; http?: typeof fetch; store?: EvidenceStore; preferred?: Record<string, string[]> } = {}) {
    this.base = options.base ?? "https://wellknown.network/api/v1";
    this.key = options.key;
    this.deadline = options.deadline ?? 4000;
    this.http = options.http ?? fetch;
    this.store = options.store;
    this.preferred = options.preferred ?? {};
    this.findDeadline = options.findDeadline ?? options.deadline ?? 45000;
  }
  async request(path: string, body?: unknown, options: { fresh?: boolean; authorized?: boolean; deadline?: number } = {}): Promise<Response> {
    const cacheKey = JSON.stringify([path, body]);
    const cacheable = body === undefined || path === "/resolve";
    const cached = this.cache.get(cacheKey);
    if (cacheable && !options.fresh && cached && cached.until > Date.now()) return cached.response;
    const active = this.inFlight.get(cacheKey);
    if (cacheable && active) return active;
    const execute = async (): Promise<Response> => {
      const started = performance.now();
      const elapsedMs = () => Math.round(performance.now() - started);
      const signal = AbortSignal.timeout(options.deadline ?? this.deadline);
      let status: number | undefined;
      try {
        const response = await this.http(this.base + path, {
          method: body === undefined ? "GET" : "POST", redirect: "error", signal,
          headers: {
            Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            ...(this.key && options.authorized !== false ? { Authorization: "Bearer " + this.key } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        status = response.status;
        const value = await response.json() as Json;
        const result = { status: response.status, value, elapsedMs: elapsedMs() };
        if (cacheable && response.ok) {
          if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(cacheKey, { response: result, until: Date.now() + 60_000 });
        }
        return result;
      } catch {
        return { status, reason: signal.aborted ? "timeout" : "unavailable", elapsedMs: elapsedMs() };
      }
    };
    if (!cacheable) return execute();
    const pending = execute().finally(() => this.inFlight.delete(cacheKey));
    this.inFlight.set(cacheKey, pending);
    return pending;
  }
  async details(candidateId: string, fresh = false): Promise<Indexed> {
    const root = "/agents/" + candidateId;
    const paths = [root, root + "/status", root + "/tools", root + "/history?kind=tool_surface_changed&limit=500"];
    const results = await Promise.all(paths.map(path => this.request(path, undefined, { fresh })));
    const [record, status, surface, history] = results.map(result => result.status === 200 ? result.value : undefined);
    return {
      record, status, hit: this.hits.get(candidateId), observed: surface?.current === null ? null : Array.isArray(surface?.current?.tools) ? surface?.current : undefined,
      events: Array.isArray(history?.events) ? history?.events : undefined,
      unavailable: paths.filter((_, index) => results[index].status !== 200),
      requests: paths.map((path, index) => ({ path, ms: results[index].elapsedMs,
        state: results[index].reason ?? String(results[index].status ?? "unavailable") })) ,
    };
  }
  async find(need: string, limit: number, update?: (data: FindResult) => void): Promise<FindResponse> {
    const key = sha(need.trim().replace(/\s+/g, " ").toLowerCase());
    // Keep the saved candidate set independent of the caller’s display limit.
    const project = (data: FindResult) => ({ ...data, candidates: data.candidates.slice(0, limit) });
    let job = this.discoveries.get(key);
    if (!job) {
      const listeners = new Set<(data: FindResult) => void>();
      const freshJob = { listeners, latest: undefined as FindResult | undefined, done: undefined! as Promise<FindResponse> };
      freshJob.done = this.discover(need, key, data => {
        freshJob.latest = data;
        for (const listener of listeners) listener(data);
      }).finally(() => this.discoveries.delete(key));
      this.discoveries.set(key, freshJob);
      job = freshJob;
    }
    const listener = (data: FindResult) => update?.(project(data));
    job.listeners.add(listener);
    if (job.latest) listener(job.latest);
    try {
      const data = await job.done;
      return data.state === "ok" ? project(data) : {
        ...data, lastSaved: data.lastSaved ? { ...data.lastSaved, data: project(data.lastSaved.data) } : null,
      };
    } finally { job.listeners.delete(listener); }
  }

  private async discover(need: string, key: string, emit: (data: FindResult) => void): Promise<FindResponse> {
    const started = Date.now();
    const sources = {
      resolve: this.request("/resolve", { need, limit: 20, protocols: ["mcp"], remoteOnly: false }, { deadline: this.findDeadline }),
      search: this.request("/search?" + new URLSearchParams({ q: need, limit: "20", protocol: "mcp", kind: "mcp_server" }), undefined, { deadline: this.findDeadline }),
    };
    const rows = new Map<string, Json>();
    const answered: string[] = [];
    const details = new Map<string, Promise<FindCandidate>>();
    const enriched = new Map<string, FindCandidate>();
    const preferred = this.preferred[need.trim().toLowerCase()] ?? [];
    const displayRows = () => [...rows.values()].sort((a,b) =>
      Number(preferred.includes(b.id)) - Number(preferred.includes(a.id))).slice(0,6);
    const snapshot = () => displayRows().map(row => enriched.get(row.id) ?? basic(row));
    let complete = false;
    const results: Response[] = [];
    let total: number | null = null;
    let latest: FindResult | undefined;
    let save = Promise.resolve();
    const publish = (candidates: FindCandidate[]) => {
      latest = { state: "ok", answeredAt: new Date().toISOString(), method: answered[0], sources: [...answered],
        timeMs: Date.now() - started, total, candidates };
      const snapshot = latest;
      save = save.then(() => this.store?.saveFind(key, { at: snapshot.answeredAt, data: snapshot })).catch(error => {
        console.error("Could not save discovery.", error instanceof Error ? error.name : "Error");
      });
      emit(snapshot);
    };
    const decorate = async (row: Json): Promise<FindCandidate> => {
      const detail = await this.details(row.id);
      return { ...basic(row), untrustedData: { ...basic(row).untrustedData, declared: detail.record?.declared },
        status: detail.status?.status ?? row.status, reliability30d: detail.status?.reliability ?? null,
        observedSurface: detail.observed === undefined ? null : detail.observed !== null,
        observedToolCount: detail.observed?.tools.length ?? null, toolSurfaceChanges: detail.events?.length ?? null,
        authenticationBoundary: authBoundary(detail), targets: targets(detail, row), unavailable: detail.unavailable };
    };
    await Promise.all(Object.entries(sources).map(async ([method, reply]) => {
      const selected = await reply;
      results.push(selected);
      const hits = method === "resolve" ? selected.value?.candidates : selected.value?.results;
      if (selected.status !== 200 || !Array.isArray(hits)) return;
      answered.push(method);
      if (typeof selected.value?.total === "number") total = selected.value.total;
      for (const row of hits) {
        if (!id.safeParse(row?.id).success) continue;
        const merged = { ...rows.get(row.id), ...row };
        if (this.hits.size >= 256) this.hits.delete(this.hits.keys().next().value!);
        this.hits.set(row.id, merged);
        rows.set(row.id, merged);

      }
      publish(snapshot());
      const lookup = displayRows().map(row => {
        let pending = details.get(row.id);
        if (!pending) {
          pending = decorate(row).then(data => { enriched.set(row.id, data); return data; });
          details.set(row.id, pending);
        }
        return pending;
      });
      void Promise.all(lookup).then(() => { if (!complete) publish(snapshot()); }).catch(() => {});

    }));
    if (latest) {
      const remaining = this.findDeadline - (Date.now() - started);
      if (details.size && remaining > 0) {
        const timer = AbortSignal.timeout(remaining);
        await Promise.race([
          Promise.all([...details].map(async ([id, detail]) => { enriched.set(id, await detail); })),
          new Promise(resolve => timer.addEventListener("abort", resolve, { once: true })),
        ]);
        if (enriched.size) publish(snapshot());
      }
      complete = true;
      await save;
      return latest;
    }
    const timeMs = Date.now() - started;
    const timedOut = results.some(result => result.reason === "timeout");
    const lastSaved = await this.store?.loadFind<{ at: string; data: FindResult }>(key).catch(() => null) ?? null;
    return { state: timedOut ? "index_timeout" : "index_error", timeMs, candidates: [], lastSaved,
      message: timedOut ? "The index did not answer in " + (timeMs / 1000).toFixed(1) + " s." : "The index returned an error." };
  }
}

export const PRESET_NEEDS = ["fetch a web page as markdown", "get the weather forecast", "read text from a PDF"];
function basic(row: Json) {
  return { id: row.id, handle: row.handle, untrustedData: { name: row.name, summary: row.summary, declared: undefined as Json | undefined },
    status: row.status, reliability30d: null as Json | null, observedSurface: null as boolean | null,
    observedToolCount: null as number | null, toolSurfaceChanges: null as number | null,
    authenticationBoundary: null as boolean | null, targets: targets({ unavailable: [], requests: [] }, row), unavailable: [] as string[] };
}
type FindCandidate = ReturnType<typeof basic>;
export type FindResult = { state: "ok"; answeredAt: string; method: string; sources: string[]; timeMs: number; total: number | null; candidates: FindCandidate[] };
export type FindResponse = FindResult | { state: "index_timeout" | "index_error"; timeMs: number; candidates: []; message: string; lastSaved: { at: string; data: FindResult } | null };

function authBoundary(detail: Indexed) {
  const endpoints = detail.status?.endpoints;
  if (detail.observed === undefined || !Array.isArray(endpoints)) return null;
  if (detail.observed !== null) return false;
  if (!endpoints.length || endpoints.some(item => typeof item?.auth?.authRequired !== "boolean")) return null;
  return endpoints.every(item => item.auth.authRequired === true);
}

export function targets(detail: Indexed, hit = detail.hit): Target[] {
  const result: Target[] = [];
  const candidates = [detail.record?.observed?.package, hit?.packageFacts].filter(Boolean);
  for (const candidate of candidates) {
    const parsed = target.safeParse({ kind: candidate.registry, name: candidate.name, version: candidate.latestVersion });
    if (parsed.success) result.push(parsed.data);
  }
  const remoteUrls = [hit?.primaryEndpointUrl, ...(detail.status?.endpoints ?? []).map((row: Json) => row.url),
    ...(detail.record?.declared?.endpoints ?? []).map((row: Json) => row.url)];
  for (const url of new Set(remoteUrls)) {
    const parsed = target.safeParse({ kind: "remote", url });
    if (parsed.success) result.push(parsed.data);
  }
  return [...new Map(result.map(item => [JSON.stringify(item), item])).values()];
}
