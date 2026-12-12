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
    const project = (data: FindResult) => {
      const candidates = rankedCandidates(data.candidates).slice(0, Math.min(limit, 6)).map(candidate => ({
        ...candidate, indexObservation: observationLabel(candidate),
      }));
      return { ...data, candidates,
        credentialsNote: candidates.some(candidate => candidate.authenticationBoundary)
          ? "Trials run without credentials." : undefined };
    };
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
    // Two index requests plus the former four detail requests for each of six candidates.
    const budget = 26;
    let requests = 0;
    const get = (path: string, body?: unknown): Promise<Response> => {
      const remaining = this.findDeadline - (Date.now() - started);
      if (requests >= budget || remaining <= 0) return Promise.resolve({ elapsedMs:0, reason:"unavailable" });
      requests++;
      return this.request(path,body,{deadline:Math.min(remaining,body || path.startsWith("/search?") ? this.findDeadline : this.deadline)});
    };
    const search = (offset = 0) => get("/search?" + new URLSearchParams({q:need,limit:"20",
      ...(offset ? {offset:String(offset)} : {}),protocol:"mcp",kind:"mcp_server"}));
    const sources = {
      resolve: get("/resolve", { need, limit: 20, protocols: ["mcp"], remoteOnly: false }),
      search: search(),
    };
    const rows = new Map<string, Json>();
    const answered: string[] = [];
    const screens = new Map<string, Promise<void>>();
    const enriched = new Map<string, FindCandidate>();
    const preferred = this.preferred[need.trim().toLowerCase()] ?? [];
    const orderedRows = () => [...rows.values()].sort((a,b) =>
      Number(preferred.includes(b.id)) - Number(preferred.includes(a.id)));
    const snapshot = () => rankedCandidates(orderedRows().map(row => enriched.get(row.id) ?? basic(row))).slice(0,6);
    const results: Response[] = [];
    let total: number | null = null;
    let searchOffset = 0;
    let latest: FindResult | undefined;
    let complete = false;
    let save = Promise.resolve();
    const publish = () => {
      latest = { state: "ok", answeredAt: new Date().toISOString(), method: answered[0], sources: [...answered],
        timeMs: Date.now() - started, total, candidates:snapshot() };
      const saved = latest;
      save = save.then(() => this.store?.saveFind(key, { at: saved.answeredAt, data: saved })).catch(error => {
        console.error("Could not save discovery.", error instanceof Error ? error.name : "Error");
      });
      emit(saved);
    };
    const merge = (hits: Json[]) => {
      const added: Json[] = [];
      for (const row of hits) {
        if (!id.safeParse(row?.id).success) continue;
        const merged = { ...rows.get(row.id), ...row };
        if (!rows.has(row.id)) added.push(merged);
        if (this.hits.size >= 256) this.hits.delete(this.hits.keys().next().value!);
        this.hits.set(row.id, merged);
        rows.set(row.id, merged);
      }
      return added;
    };
    const statuses = new Map<string, Json>();
    const screen = (row: Json) => {
      const existing = screens.get(row.id);
      if (existing) return existing;
      const lookup = (async () => {
        const root = "/agents/" + row.id;
        const {status,value} = await get(root + "/status?limit=1");
        if (status !== 200 || !value) return;
        statuses.set(row.id,value);
        let surface = value.toolSurface;
        // Older responses may omit the surface summary.
        if (!Object.hasOwn(value,"toolSurface")) {
          const result = await get(root + "/tools");
          const tools = result.value?.current?.tools;
          surface = result.value?.current === null ? null : Array.isArray(tools) ? {toolCount:tools.length} : undefined;
        }
        const observedSurface = surface === undefined ? null : surface !== null;
        const endpoints = Array.isArray(value.endpoints) ? value.endpoints : [];
        const boundary = observedSurface
          ? endpoints.some((item: Json) => item.id === surface.endpointId && item.auth?.authRequired === true) ||
            [401,403].includes(value.observations?.[0]?.httpStatus)
          : endpoints.length && endpoints.every((item: Json) => item.auth?.authRequired === true) ? true : null;
        const authStatus = value.observations?.[0]?.httpStatus;
        enriched.set(row.id,{ ...basic(rows.get(row.id) ?? row), status:value.status ?? row.status,
          reliability30d:value.reliability ?? null, observedSurface, observedToolCount:surface?.toolCount ?? null,
          authenticationBoundary:boundary, authenticationStatus:[401,403].includes(authStatus) ? authStatus : null,
          targets:targets({status:value,unavailable:[],requests:[]},row) });
      })();
      screens.set(row.id,lookup);
      return lookup;
    };
    await Promise.all(Object.entries(sources).map(async ([method, reply]) => {
      const selected = await reply;
      results.push(selected);
      const hits = method === "resolve" ? selected.value?.candidates : selected.value?.results;
      if (selected.status !== 200 || !Array.isArray(hits)) return;
      answered.push(method);
      if (method === "search") searchOffset = hits.length;
      if (typeof selected.value?.total === "number") total = selected.value.total;
      merge(hits);
      publish();
      if (screens.size === 0) void Promise.all(orderedRows().slice(0,6).map(screen))
        .then(() => { if (!complete) publish(); }).catch(() => {});
    }));
    if (latest) {
      await Promise.all(orderedRows().slice(0,6).map(screen));
      if (snapshot().filter(observedWithoutAuth).length < 3 && Date.now() - started < this.findDeadline) {
        const more = searchOffset > 0 || !answered.includes("search") ? await search(searchOffset) : undefined;
        const extra = more?.status === 200 && Array.isArray(more.value?.results) ? merge(more.value.results) : [];
        if (extra.length) answered.push("search_more");
        const slots = Math.min(5, Math.max(0,budget - requests - 12));
        const existing = orderedRows().filter(row => !screens.has(row.id) && !extra.some(hit => hit.id === row.id));
        const leading = existing.slice(0, Math.max(0,slots - Math.min(2,extra.length)));
        const pool = [...leading,...extra,...existing.slice(leading.length)];
        await Promise.all(pool.slice(0,slots).map(screen));
      }
      await Promise.all(snapshot().map(async candidate => {
        const root = "/agents/" + candidate.id;
        const [record,history] = await Promise.all([get(root),get(root + "/history?kind=tool_surface_changed&limit=500")]);
        enriched.set(candidate.id,{...candidate,
          untrustedData:{...candidate.untrustedData,declared:record.value?.declared},
          toolSurfaceChanges:Array.isArray(history.value?.events) ? history.value.events.length : null,
          targets:targets({record:record.value,status:statuses.get(candidate.id),unavailable:[],requests:[]},rows.get(candidate.id)),
          unavailable:[...(statuses.has(candidate.id) ? [] : [root + "/status"]),
            ...(record.status === 200 ? [] : [root]), ...(history.status === 200 ? [] : [root + "/history"])],
        });
      }));
      complete = true;
      publish();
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
    authenticationBoundary: null as boolean | null, authenticationStatus: null as number | null,
    indexObservation: "Index tool observation is unavailable.", targets: targets({ unavailable: [], requests: [] }, row), unavailable: [] as string[] };
}
type FindCandidate = ReturnType<typeof basic>;
export type FindResult = { state: "ok"; answeredAt: string; method: string; sources: string[]; timeMs: number; total: number | null; candidates: FindCandidate[]; credentialsNote?: string };
export type FindResponse = FindResult | { state: "index_timeout" | "index_error"; timeMs: number; candidates: []; message: string; lastSaved: { at: string; data: FindResult } | null };

function observedWithoutAuth(candidate: FindCandidate) {
  return candidate.observedSurface === true && candidate.authenticationBoundary === false;
}
function rankedCandidates(candidates: FindCandidate[]) {
  return [...candidates].sort((a,b) => Number(observedWithoutAuth(b)) - Number(observedWithoutAuth(a)));
}
function observationLabel(candidate: FindCandidate) {
  if (observedWithoutAuth(candidate)) return "Index observed its tools without credentials.";
  if (candidate.authenticationBoundary) {
    if (candidate.observedSurface) return "Index observed its tools before; the latest check reported authentication.";
    return "Index reached only an authentication boundary" + (candidate.authenticationStatus ?
      "; the latest check returned " + candidate.authenticationStatus + "." : ".");
  }
  return candidate.observedSurface === false ? "Index has not observed this server’s tools." : "Index tool observation is unavailable.";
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
