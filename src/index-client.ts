import { id, target, type Target, type Tool } from "./model.ts";

type Json = Record<string, any>;
type Response = { value?: Json; status?: number; reason?: "timeout" | "unavailable"; elapsedMs: number };
export type Indexed = {
  record?: Json; status?: Json; observed?: { tools: Tool[]; endpointId?: string; lastSeenAt?: string } | null;
  events?: Json[]; unavailable: string[]; hit?: Json; requests: { path: string; ms: number; state: string }[];
};

export class IndexClient {
  private readonly hits = new Map<string, Json>();
  private readonly savedFinds = new Map<string, { at: string; data: FindResult }>();
  private readonly cache = new Map<string, { until: number; response: Response }>();
  private readonly inFlight = new Map<string, Promise<Response>>();
  private readonly base: string;
  private readonly key?: string;
  private readonly deadline: number;
  private readonly http: typeof fetch;
  constructor(options: { base?: string; key?: string; deadline?: number; http?: typeof fetch } = {}) {
    this.base = options.base ?? "https://wellknown.network/api/v1";
    this.key = options.key;
    this.deadline = options.deadline ?? 4000;
    this.http = options.http ?? fetch;
  }
  async request(path: string, body?: unknown, options: { fresh?: boolean; authorized?: boolean } = {}): Promise<Response> {
    const cacheKey = JSON.stringify([path, body]);
    const cacheable = body === undefined || path === "/resolve";
    const cached = this.cache.get(cacheKey);
    if (cacheable && !options.fresh && cached && cached.until > Date.now()) return cached.response;
    const active = this.inFlight.get(cacheKey);
    if (cacheable && active) return active;
    const execute = async (): Promise<Response> => {
      const started = performance.now();
      const elapsedMs = () => Math.round(performance.now() - started);
      const signal = AbortSignal.timeout(this.deadline);
      try {
        const response = await this.http(this.base + path, {
          method: body === undefined ? "GET" : "POST", redirect: "error", signal,
          headers: {
            Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            ...(this.key && options.authorized !== false ? { Authorization: "Bearer " + this.key } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const value = await response.json() as Json;
        const result = { status: response.status, value, elapsedMs: elapsedMs() };
        if (cacheable && response.ok) {
          if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(cacheKey, { response: result, until: Date.now() + 60_000 });
        }
        return result;
      } catch {
        return { reason: signal.aborted ? "timeout" : "unavailable", elapsedMs: elapsedMs() };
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
  async find(need: string, limit: number) {
    const data = await this.discover(need, limit);
    const key = JSON.stringify([need, limit]);
    if (data.state === "ok") {
      if (this.savedFinds.size >= 128) this.savedFinds.delete(this.savedFinds.keys().next().value!);
      this.savedFinds.set(key, { at: data.answeredAt, data });
      return data;
    }
    return { ...data, lastSaved: this.savedFinds.get(key) ?? null };
  }
  async discover(need: string, limit: number) {
    const resolved = await this.request("/resolve", { need, limit, protocols: ["mcp"], remoteOnly: false });
    const fallback = resolved.status === 200 && resolved.value?.candidates?.length ? undefined :
      await this.request("/search?" + new URLSearchParams({ q: need, limit: String(limit), protocol: "mcp", kind: "mcp_server" }));
    const selected = fallback ?? resolved;
    const timeMs = resolved.elapsedMs + (fallback?.elapsedMs ?? 0);
    if (selected.status !== 200) {
      const timedOut = selected.reason === "timeout" || resolved.reason === "timeout";
      return {
        state: timedOut ? "index_timeout" as const : "index_error" as const, timeMs,
        message: timedOut ? "The index did not answer in " + (timeMs / 1000).toFixed(1) + " s." : "The index returned an error.",
        candidates: [],
      };
    }
    const hits = fallback ? selected.value?.results : selected.value?.candidates;
    const rows = (Array.isArray(hits) ? hits : []).filter(hit => id.safeParse(hit?.id).success).slice(0, limit);
    for (const row of rows) {
      if (this.hits.size >= 256) this.hits.delete(this.hits.keys().next().value!);
      this.hits.set(row.id, row);
    }
    return {
      state: "ok" as const, answeredAt: new Date().toISOString(), method: fallback ? "search" : "resolve", timeMs, total: selected.value?.total ?? null,
      candidates: await Promise.all(rows.map(async row => {
        const detail = await this.details(row.id);
        return {
          id: row.id, handle: row.handle, untrustedData: { name: row.name, summary: row.summary, declared: detail.record?.declared },
          status: detail.status?.status ?? row.status, reliability30d: detail.status?.reliability ?? null,
          observedSurface: detail.observed === undefined ? null : detail.observed !== null,
          observedToolCount: detail.observed?.tools.length ?? null,
          toolSurfaceChanges: detail.events?.length ?? null,
          authenticationBoundary: authBoundary(detail), targets: targets(detail, row), unavailable: detail.unavailable,
        };
      })),
    };
  }
}

type FindResult = Extract<Awaited<ReturnType<IndexClient["discover"]>>, {state: "ok"}>;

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
