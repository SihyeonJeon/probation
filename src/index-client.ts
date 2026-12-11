import { id, target, type Target, type Tool } from "./model.ts";

type Json = Record<string, any>;
type Response = { value?: Json; status?: number; reason?: "timeout" | "unavailable"; elapsedMs: number };
export type Indexed = {
  record?: Json; status?: Json; observed?: { tools: Tool[]; endpointId?: string; lastSeenAt?: string } | null;
  events?: Json[]; unavailable: string[];
};

export class IndexClient {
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
      record, status, observed: surface?.current === null ? null : Array.isArray(surface?.current?.tools) ? surface?.current : undefined,
      events: Array.isArray(history?.events) ? history?.events : undefined,
      unavailable: paths.filter((_, index) => results[index].status !== 200),
    };
  }
  async find(need: string, limit: number) {
    const resolved = await this.request("/resolve", { need, limit, protocols: ["mcp"], remoteOnly: false });
    const fallback = resolved.status === 200 && resolved.value?.candidates?.length ? undefined :
      await this.request("/search?" + new URLSearchParams({ q: need, limit: String(limit), protocol: "mcp", kind: "mcp_server" }));
    const selected = fallback ?? resolved;
    const timeMs = resolved.elapsedMs + (fallback?.elapsedMs ?? 0);
    if (selected.status !== 200) {
      const timedOut = selected.reason === "timeout" || resolved.reason === "timeout";
      return {
        state: timedOut ? "index_timeout" : "index_error", timeMs,
        message: timedOut ? "The index did not answer in " + (timeMs / 1000).toFixed(1) + " s." : "The index returned an error.",
        candidates: [],
      };
    }
    const hits = fallback ? selected.value?.results : selected.value?.candidates;
    const rows = (Array.isArray(hits) ? hits : []).filter(hit => id.safeParse(hit?.id).success).slice(0, limit);
    return {
      state: "ok", method: fallback ? "search" : "resolve", timeMs, total: selected.value?.total ?? null,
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

function authBoundary(detail: Indexed) {
  const endpoints = detail.status?.endpoints;
  if (detail.observed === undefined || !Array.isArray(endpoints)) return null;
  return detail.observed === null && endpoints.some(item => item?.auth?.authRequired === true);
}

export function targets(detail: Indexed, hit?: Json): Target[] {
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
