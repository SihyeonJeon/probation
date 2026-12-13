import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { destinations, type ProbeResult, type Target, type Tool, type TrialInput, SERVICE_NAME } from "./model.ts";

const probeFile = new URL("../guest/probe.py", import.meta.url);
const tunnelFile = fileURLToPath(new URL("../guest/tunnel.py", import.meta.url));

export type NetworkHit = { host: string; count: number; stages?: string[] };
export type RunResult = {
  probe: ProbeResult;
  ms: number;
  readyMs?: number;
  cleanup: "destroyed" | "failed" | "not_created" | "unknown";
  network?: NetworkHit[];
  networkMethod: string;
  providerFacts?: {
    provider?: string; slug?: string; createMs: number; execMs?: number; destroyMs?: number;
    vcpu?: number; memoryMib?: number;
    estimatedMicroUsd?: number; startedAt?: string; endedAt?: string; egressMode?: string;
  };
};
export type SandboxRequest = {
  target: Target; calls: TrialInput["calls"]; extraHosts: string[]; expectedTools?: Tool[]; preset?: boolean;
};
export type Stage = (name: string, elapsedMs: number) => void;
export interface Sandbox {
  name: string;
  run(input: SandboxRequest, stage?: Stage): Promise<RunResult>;
}

function reporter(config: SandboxRequest, proxy: boolean) {
  return { ...config, allowedHosts: destinations(config.target, config.extraHosts), proxy, clientName: SERVICE_NAME };
}
function failure(stage: string, code: string): ProbeResult {
  return { failure: { stage, code }, calls: [], timingsMs: {} };
}
export function digestReport(output: string): ProbeResult {
  const lines = output.split("\n");
  const report = lines.findLast(line => line.startsWith("REPORT "));
  if (report) {
    try {
      const result = JSON.parse(report.slice(7)) as ProbeResult;
      const bootstrap = /^BOOTSTRAP_MS (\d+)\r?$/m.exec(output);
      if (bootstrap) result.timingsMs.runtimeBootstrap = Number(bootstrap[1]);
      return result;
    } catch {}
  }
  const stage = lines.findLast(line => /^STAGE [a-z_0-9]+\r?$/.test(line))?.trim().slice(6);
  return failure(stage ?? "sandbox_exec", "no_guest_report");
}
function summarize(hosts: [string, string | undefined][]) {
  const summary = new Map<string, NetworkHit>();
  for (const [host, stage] of hosts) {
    const hit = summary.get(host) ?? { host, count: 0 };
    hit.count++;
    if (stage) hit.stages = [...new Set([...(hit.stages ?? []), stage])];
    summary.set(host, hit);
  }
  return [...summary.values()];
}

export class QemuSandbox implements Sandbox {
  readonly name = "QEMU";
  private readonly assets: string;
  constructor(assets: string) { this.assets = assets; }
  async run(input: SandboxRequest, progress?: Stage): Promise<RunResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const dir = await mkdtemp(join(tmpdir(), "mcp-guest-"));
    const work = async (): Promise<RunResult> => {
      const config = reporter(input, false);
      const guestHosts = Object.fromEntries(config.allowedHosts.map((host, index) => [host, "10.0.2." + (100 + index)]));
      const body = Buffer.from(JSON.stringify({ ...config, guestHosts }));
      const disk = join(dir, "config");
      const data = Buffer.alloc(Math.ceil(body.length / 512) * 512);
      body.copy(data);
      await writeFile(disk, data, { mode: 0o600 });
      const log = join(dir, "egress");
      const forwards = Object.entries(guestHosts).map(([host, ip]) =>
        ",guestfwd=tcp:" + ip + ":443-cmd:/usr/bin/python3 " + tunnelFile + " " + host).join("");
      const root = join(this.assets, "root");
      const lib = join(root, "usr/lib/x86_64-linux-gnu");
      const child = spawn(join(root, "usr/bin/qemu-system-x86_64"), [
        "-nodefaults", "-no-user-config", "-machine", "q35,accel=tcg", "-cpu", "max", "-smp", "1", "-m", "1024",
        "-bios", join(root, "usr/share/seabios/bios-256k.bin"), "-L", join(root, "usr/share/qemu"),
        "-display", "none", "-serial", "stdio", "-monitor", "none", "-no-reboot",
        "-netdev", "user,id=bound,restrict=on,ipv6=off" + forwards, "-device", "virtio-net-pci,netdev=bound,romfile=",
        "-drive", "if=none,id=config,format=raw,readonly=on,file=" + disk, "-device", "virtio-blk-pci,drive=config",
        "-kernel", join(this.assets, "kernel"), "-initrd", join(this.assets, "core.cpio"),
        "-append", "console=ttyS0 quiet panic=1 trials_size=" + body.length,
      ], { stdio: ["ignore", "pipe", "pipe"], env: {
        PATH: "/usr/bin:/bin", LD_LIBRARY_PATH: lib, QEMU_MODULE_DIR: join(lib, "qemu"), TRIAL_EGRESS: log,
      } });
      child.stderr.resume();
      let output = "";
      let readyMs: number | undefined;
      let launched = true;
      const stages: { at: number; name: string }[] = [];
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let bytesRead = 0;
      child.stdout.on("data", (data: Buffer) => { bytesRead += data.length; if (bytesRead > 2_000_000) child.kill("SIGKILL"); });
      lines.on("line", line => {
        if (output.length < 1_500_000) output += line + "\n";
        if (line === "READY") {
          readyMs = elapsed();
          progress?.("sandbox_ready", readyMs);
        } else if (/^STAGE [a-z_0-9]+$/.test(line)) {
          const name = line.slice(6);
          stages.push({ at: Date.now(), name });
          progress?.(name, elapsed());
        }
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 115_000);
      try {
        await new Promise<void>(resolve => {
          child.once("error", () => { launched = false; resolve(); });
          child.once("close", () => resolve());
        });
      } finally {
        clearTimeout(timer);
        lines.close();
      }
      const network = await readFile(log, "utf8").catch(() => "");
      const hits: [string, string | undefined][] = network.trim().split("\n").filter(Boolean).map(line => {
        const [stamp, host] = line.split("\t");
        return [host, stages.findLast(stage => stage.at <= Number(stamp))?.name];
      });
      return {
        probe: readyMs === undefined ? failure("sandbox_start", "guest_unavailable") : digestReport(output),
        ms: elapsed(), readyMs, cleanup: launched ? "destroyed" : "not_created",
        network: launched ? summarize(hits) : undefined,
        networkMethod: "Successful HTTPS forwards at the QEMU host. Gateway-side requests are outside this view.",
      };
    };
    try { return await work(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

async function cloudCommand(input: SandboxRequest, freeEc2 = false) {
  const source = gzipSync(await readFile(probeFile)).toString("base64");
  const config = gzipSync(JSON.stringify({ ...reporter(input, true), enforceProxy: freeEc2 })).toString("base64");
  let bootstrap = "";
  if (freeEc2 && input.target.kind !== "remote") {
    const script = (await readFile(new URL("../guest/bootstrap.sh", import.meta.url))).toString("base64");
    bootstrap = "echo STAGE runtime_bootstrap; began=$(date +%s%3N); " +
      "printf '%s' '" + script + "' | base64 -d > bootstrap.sh; " +
      "sh bootstrap.sh " + input.target.kind + "; echo BOOTSTRAP_MS $(($(date +%s%3N)-began)); ";
  }
  return "set -eu; umask 077; d=$(mktemp -d); cd \"$d\"; " +
    "printf '%s' '" + source + "' | base64 -d | gzip -dc > probe.py; " +
    "printf '%s' '" + config + "' | base64 -d | gzip -dc > config.json; " +
    bootstrap + "chmod -R a+rX runtime 2>/dev/null || true; " +
    "ulimit -f 4096; env -i PATH=\"$d/runtime/bin:$PATH\" LANG=C.UTF-8 timeout -k 2 95 python3 probe.py config.json";
}
type Json = Record<string, any>;

class ProviderError extends Error {
  readonly status: number;
  readonly detail?: string;
  constructor(status: number, detail?: string) {
    super("Sandbox provider request failed."); this.status = status; this.detail = detail;
  }
}
async function cloud(base: string, key: string, path: string, method: string, body?: unknown, headers?: Record<string,string>, timeout = 110_000): Promise<Json> {
  const response = await fetch(base + path, {
    method, redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { Authorization: "Bearer " + key, Accept: "application/json", ...headers,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    let detail: string | undefined;
    try {
      const body = JSON.parse(raw) as Json;
      if (typeof body.message === "string") detail = body.message.slice(0, 800);
    } catch {}
    throw new ProviderError(response.status, detail);
  }
  return raw.trim() ? JSON.parse(raw) as Json : {};
}
function cloudError(stage: string, error: unknown) {
  const result = failure(stage, error instanceof ProviderError ? "provider_http_error"
    : error instanceof Error && error.name === "TimeoutError" ? "provider_deadline" : "provider_unavailable");
  if (error instanceof ProviderError) {
    result.failure!.status = error.status;
    result.diagnostic = error.detail;
  }
  return result;
}
export function cloudNetwork(probe: ProbeResult) {
  if (!Array.isArray(probe.networkEvents)) {
    return Array.isArray(probe.destinations) ? summarize(probe.destinations.map(host => [host, undefined])) : undefined;
  }
  const result = new Map<string, { connections: Set<number>; stages: Set<string> }>();
  for (const [index, event] of probe.networkEvents.entries()) {
    const row = result.get(event.host) ?? { connections: new Set(), stages: new Set() };
    row.connections.add(event.connection ?? index);
    row.stages.add(event.stage);
    result.set(event.host, row);
  }
  return [...result].map(([host, row]) => ({ host, count: row.connections.size, stages: [...row.stages] }));
}

async function uploadSandFile(base: string, key: string, sandboxPath: string, path: string, body: string) {
  const response = await fetch(base + sandboxPath + "/files/content?" + new URLSearchParams({ path }), {
    method: "PUT", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/octet-stream" }, body,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as Json | null;
    throw new ProviderError(response.status, typeof data?.message === "string" ? data.message.slice(0, 800) : undefined);
  }
}

async function prepareSandRun(base: string, key: string, path: string, input: SandboxRequest, freeEc2: boolean) {
  const directory = "/tmp/mcp-probe-" + randomUUID();
  const bootstrap = freeEc2 && input.target.kind !== "remote";
  const prepared = await cloud(base, key, path + "/exec", "POST", {
    command: "umask 077; mkdir " + directory, timeout_seconds: 10,
  });
  if (prepared.exit_code !== 0) throw new Error("Sandbox workspace unavailable.");
  const files = [
    ["probe.py", await readFile(probeFile, "utf8")],
    ["config.json", JSON.stringify({ ...reporter(input, true), enforceProxy: freeEc2 })],
  ];
  if (bootstrap) files.push(["bootstrap.sh", await readFile(new URL("../guest/bootstrap.sh", import.meta.url), "utf8")]);
  for (const [name, content] of files) await uploadSandFile(base, key, path, directory + "/" + name, content);
  const setup = bootstrap ? "echo STAGE runtime_bootstrap; began=$(date +%s%3N); echo BOOTSTRAP_AT $began; sh bootstrap.sh " + input.target.kind +
    "; echo BOOTSTRAP_MS $(($(date +%s%3N)-began)); chmod -R a+rX runtime; " : "";
  const fileLimit = freeEc2 && input.target.kind === "npm" ? "" : "ulimit -f 4096; ";
  return "set -eu; umask 077; cd " + directory + "; " + setup +
    fileLimit + "env -i PATH=\"$PWD/runtime/bin:$PATH\" LANG=C.UTF-8 timeout -k 2 88 python3 probe.py config.json";
}

export class SandcoverySandbox implements Sandbox {
  readonly name = "Sandcovery";
  private readonly key: string;
  private readonly base: string;
  private readonly freeEc2: boolean;
  constructor(key: string, options: { base?: string; freeEc2?: boolean } = {}) {
    this.key = key;
    this.base = options.base ?? "https://www.sandcovery.com/api/v1";
    this.freeEc2 = options.freeEc2 ?? true;
  }
  async run(input: SandboxRequest, progress?: Stage): Promise<RunResult> {
    const started = performance.now();
    const wallStarted = Date.now();
    const elapsed = () => Math.round(performance.now() - started);
    let path: string | undefined;
    let readyMs: number | undefined;
    let cleanup: RunResult["cleanup"] = "unknown";
    let probe: ProbeResult;
    let providerFacts: RunResult["providerFacts"];
    let stage = "sandbox_start";
    try {
      const idempotency = { "Idempotency-Key": randomUUID() };
      const spec = this.freeEc2
        ? { slug: "ec2/2x4", ttl_seconds: 150, provider: { only: ["ec2"], allow_fallbacks: false } }
        : { slug: "sandcovery/2x4:fastest", ttl_seconds: 150,
          egress: { mode: "allowlist", destinations: destinations(input.target, input.extraHosts) } };
      const create = () => cloud(this.base, this.key, "/sandboxes", "POST", spec, idempotency, 55_000);
      let created: Json;
      try { created = await create(); } catch (error) {
        if (error instanceof ProviderError) throw error;
        created = await create();
      }
      if (!/^sbx_[a-zA-Z0-9_-]+$/.test(created.id ?? "")) throw new Error("Invalid sandbox response.");
      path = "/sandboxes/" + created.id;
      providerFacts = { provider: created.provider, slug: created.slug, createMs: elapsed(),
        egressMode: created.egress?.mode, startedAt: created.started_at, vcpu: created.vcpu, memoryMib: created.memory_mib };
      if (created.status !== "running" || (this.freeEc2 ? created.provider !== "ec2" :
        created.egress?.mode !== "allowlist")) {
        throw new Error("Sandbox policy unavailable.");
      }
      readyMs = elapsed();
      progress?.("sandbox_ready", readyMs);
      stage = "sandbox_upload";
      progress?.(stage, elapsed());
      const command = await prepareSandRun(this.base, this.key, path, input, this.freeEc2);
      stage = "sandbox_exec";
      progress?.(stage, elapsed());
      const execStarted = elapsed();
      const result = await cloud(this.base, this.key, path + "/exec", "POST", {
        command, timeout_seconds: 120,
      }, undefined, 130_000);
      providerFacts.execMs = elapsed() - execStarted;
      probe = digestReport(result.stdout ?? "");
      const output = result.stdout ?? "";
      const boot = /^BOOTSTRAP_AT (\d+)\r?$/m.exec(output);
      if (boot) progress?.("runtime_bootstrap", Math.max(execStarted, Number(boot[1]) - wallStarted));
      for (const match of output.matchAll(/^AT ([a-z_0-9]+) (\d+)\r?$/gm)) {
        progress?.(match[1], Math.max(execStarted, Math.min(elapsed(), Number(match[2]) - wallStarted)));
      }
      if (probe.failure?.code === "no_guest_report" && typeof result.stderr === "string" && result.stderr.trim()) {
        probe.diagnostic = result.stderr.slice(0, 2048);
      }
    } catch (error) {
      probe = cloudError(stage, error);
      if (!path && error instanceof ProviderError && error.status < 500) cleanup = "not_created";
    } finally {
      if (path) {
        const destroying = elapsed();
        try {
          await cloud(this.base, this.key, path, "DELETE", undefined, undefined, 15_000);
          cleanup = "destroyed";
          if (providerFacts) providerFacts.destroyMs = elapsed() - destroying;
        } catch { cleanup = "failed"; }
      }
    }
    const ms = elapsed();
    if (cleanup === "destroyed" && path && providerFacts) {
      const final = await cloud(this.base, this.key, path, "GET", undefined, undefined, 5000).catch(() => null);
      if (final) {
        providerFacts.endedAt = final.ended_at;
        providerFacts.estimatedMicroUsd = final.cost?.estimated_micro_usd;
      }
    }
    return { probe, ms, readyMs, cleanup, providerFacts, network: cloudNetwork(probe),
      networkMethod: this.freeEc2
        ? "Successful guest-proxy connections and stages carrying traffic after runtime bootstrap. Package processes run with guest firewall rules. Provider traffic, bootstrap and gateway-side requests are outside this view."
        : "Successful guest-proxy connections. Direct traffic and gateway-side requests are outside this view." };
  }
}

export class BoxLiteCloudSandbox implements Sandbox {
  readonly name = "BoxLite Cloud";
  private readonly key: string;
  private readonly image: string;
  private readonly base: string;
  constructor(key: string, image: string, base = "https://api.boxlite.ai/v1") {
    this.key = key; this.image = image; this.base = base;
  }
  async run(input: SandboxRequest, progress?: Stage): Promise<RunResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const requestId = randomUUID();
    const name = "probe-" + requestId;
    let path: string | undefined;
    let readyMs: number | undefined;
    let cleanup: RunResult["cleanup"] = "unknown";
    let probe: ProbeResult;
    let stage = "sandbox_start";
    try {
      const box = await cloud(this.base, this.key, "/boxes", "POST", {
        name, image: this.image, cpus: 2, memory_mib: 2048,
        network: { outbound: { mode: "enabled", allow_net: destinations(input.target, input.extraHosts) },
          inbound: { mode: "disabled" } },
      }, { "Idempotency-Key": requestId }, 45_000);
      const boxId = box.box_id ?? box.id;
      if (typeof boxId !== "string" || !/^[a-zA-Z0-9_-]{1,150}$/.test(boxId)) throw new Error("Invalid sandbox response.");
      path = "/boxes/" + boxId;
      if (box.status !== "running") await cloud(this.base, this.key, path + "/start", "POST", undefined, undefined, 45_000);
      readyMs = elapsed();
      progress?.("sandbox_ready", readyMs);
      stage = "sandbox_exec";
      const response = await cloud(this.base, this.key, path + "/exec", "POST", {
        command: "sh", args: ["-c", await cloudCommand(input)], sync: true, timeout_seconds: 106,
        max_output_bytes: 1_500_000,
      });
      probe = response.stdout_truncated ? failure(stage, "output_limit") : digestReport(response.stdout ?? "");
    } catch (error) {
      probe = cloudError(stage, error);
      if (!path && error instanceof ProviderError && error.status < 500 && error.status !== 408) cleanup = "not_created";
    } finally {
      if (cleanup !== "not_created") {
        try {
          await cloud(this.base, this.key, (path ?? "/boxes/" + name) + "?force=true", "DELETE", undefined, undefined, 15_000);
          cleanup = "destroyed";
        } catch { cleanup = "failed"; }
      }
    }
    return { probe, ms: elapsed(), readyMs, cleanup, network: cloudNetwork(probe),
      networkMethod: "Successful connections through the guest HTTPS proxy. Direct traffic and gateway-side requests are outside this view." };
  }
}
