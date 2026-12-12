import { createHash } from "node:crypto";
import { z } from "zod";

export const SERVICE_NAME = "Probation";
export const id = z.string().regex(/^ag_[a-z0-9]{6,32}$/);
export const sheetId = z.uuid();
export const host = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/);
const packageName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const version = z.string().max(80).regex(/^\d[0-9A-Za-z.+!-]*$/);
const remoteUrl = z.url().max(1000).refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash &&
    host.safeParse(url.hostname).success;
}, "Use a public HTTPS endpoint on port 443.");
export const target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("remote"), url: remoteUrl }),
  z.object({
    kind: z.enum(["npm", "pypi"]), name: packageName, version,
    executable: z.string().max(80).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).optional(),
  }),
]);
export const findInput = z.object({ need: z.string().trim().min(2).max(400), limit: z.number().int().min(1).default(4) });
export const probeInput = z.object({ tool: z.string().min(1).max(160), arguments: z.record(z.string(), z.unknown()) });
export const trialInput = z.object({
  candidateId: id, need: z.string().trim().max(400).optional(), target: target.optional(), extraHosts: z.array(host).max(8).default([]),
  calls: z.array(probeInput).max(4).default([]),
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type Target = z.infer<typeof target>;
export function sameTarget(left: Target | undefined, right: Target) {
  if (!left || left.kind !== right.kind) return false;
  return left.kind === "remote" && right.kind === "remote" ? left.url === right.url :
    left.kind !== "remote" && right.kind !== "remote" && left.name === right.name && left.version === right.version;
}
export type TrialInput = z.infer<typeof trialInput>;
export type Tool = { name: string; description?: unknown; inputSchema?: unknown; outputSchema?: unknown; title?: unknown; annotations?: unknown };
export type Failure = { stage: string; code: string; status?: number };
export const noDecisionMessage = "There is nothing for the person to decide on this trial. Try another candidate from find.";
export function couldNotTry(failure: Failure) {
  const stages: Record<string,string> = {
    initialize:"initialize", tools_list:"tools/list", install:"package install", index:"index lookup",
    sandbox_start:"sandbox creation", runtime_bootstrap:"runtime setup", start:"server startup",
  };
  const stage = stages[failure.stage] ?? "the sandbox run";
  const serverStage = failure.stage === "initialize" || failure.stage === "tools_list";
  const failureMessage = failure.status && serverStage ? "The server answered " + failure.status + " at " + stage + ", before listing tools." :
    failure.status ? "The trial stopped during " + stage + " with HTTP " + failure.status + ", before listing tools." :
    failure.code === "deadline" ? "The trial timed out during " + stage + ", before listing tools." :
    failure.code === "server_exited" ? "The server exited during " + stage + ", before listing tools." :
    "The trial stopped during " + stage + ", before listing tools.";
  return { state:"could not be tried" as const, failureMessage, message:noDecisionMessage };
}
export type Snapshot = { bytes: number; sha256: string; preview: string };
export type ProbeResult = {
  tools?: Tool[];
  failure?: Failure;
  calls: { tool: string; status: string; ms: number; untrustedData?: unknown; summary?: Snapshot; attempted?: boolean }[];
  timingsMs: Record<string, number>;
  files?: string[];
  destinations?: string[];
  networkEvents?: { host: string; stage: string; connection?: number; atMs?: number }[];
  refusedHosts?: { items: { host: string; stage: string }[]; truncated: boolean };
  plantedFiles?: { items: { path: string; opened: boolean; accessed: boolean }[]; complete: boolean };
  diagnostic?: string;
  installExitCode?: number;
  serverExitCode?: number;
  storageBytesUsed?: number;
};

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).filter(key => object[key] !== undefined).sort().map(key =>
      JSON.stringify(key) + ":" + canonical(object[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

export function sha(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
const fields = ["description", "inputSchema", "outputSchema", "title", "annotations"] as const;
export function normalize(tools: Tool[]) {
  return tools.map(tool => ({
    name: tool.name, ...Object.fromEntries(fields.map(field => [field, tool[field] ?? null])),
  })).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}
export function difference(indexed: Tool[], actual: Tool[]) {
  const left = new Map(indexed.map(tool => [tool.name, tool]));
  const right = new Map(actual.map(tool => [tool.name, tool]));
  return {
    indexedOnly: [...left.keys()].filter(name => !right.has(name)).sort(),
    trialOnly: [...right.keys()].filter(name => !left.has(name)).sort(),
    changed: [...left.keys()].filter(name => right.has(name)).sort().flatMap(name => {
      const changedFields = fields.filter(field =>
        canonical(left.get(name)?.[field] ?? null) !== canonical(right.get(name)?.[field] ?? null));
      return changedFields.length ? [{ name, fields: changedFields }] : [];
    }),
  };
}

export function destinations(target: Target, extra: string[]) {
  const base = target.kind === "remote" ? [new URL(target.url).hostname]
    : target.kind === "npm" ? ["registry.npmjs.org"] : ["pypi.org", "files.pythonhosted.org"];
  return [...new Set([...base, ...extra])].sort();
}

export function probeSucceeded(status: string) { return status.startsWith("ok"); }
