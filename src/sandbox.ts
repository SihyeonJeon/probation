import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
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
};
export type SandboxRequest = {
  target: Target; calls: TrialInput["calls"]; extraHosts: string[]; expectedTools?: Tool[];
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
function digestReport(output: string): ProbeResult {
  const lines = output.split("\n");
  const report = lines.findLast(line => line.startsWith("REPORT "));
  if (report) {
    try { return JSON.parse(report.slice(7)) as ProbeResult; } catch {}
  }
  const stage = lines.findLast(line => /^STAGE [a-z_]+\r?$/.test(line))?.trim().slice(6);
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
        } else if (/^STAGE [a-z_]+$/.test(line)) {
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

async function cloudCommand(input: SandboxRequest) {
  const source = (await readFile(probeFile)).toString("base64");
  const config = Buffer.from(JSON.stringify(reporter(input, true))).toString("base64");
  return "set -eu; umask 077; d=$(mktemp -d); cd \"$d\"; " +
    "printf '%s' '" + source + "' | base64 -d > probe.py; " +
    "printf '%s' '" + config + "' | base64 -d > config.json; " +
    "ulimit -f 4096; env -i PATH=\"$PATH\" LANG=C.UTF-8 timeout -k 2 100 python3 probe.py config.json";
}
type Json = Record<string, any>;

class ProviderError extends Error {
  readonly status: number;
  constructor(status: number) { super("Sandbox provider request failed."); this.status = status; }
}
async function cloud(base: string, key: string, path: string, method: string, body?: unknown, headers?: Record<string,string>, timeout = 110_000): Promise<Json> {
  const response = await fetch(base + path, {
    method, redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { Authorization: "Bearer " + key, Accept: "application/json", ...headers,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new ProviderError(response.status);
  const raw = await response.text();
  return raw.trim() ? JSON.parse(raw) as Json : {};
}
function cloudError(stage: string, error: unknown) {
  const result = failure(stage, error instanceof ProviderError ? "provider_http_error"
    : error instanceof Error && error.name === "TimeoutError" ? "provider_deadline" : "provider_unavailable");
  if (error instanceof ProviderError) result.failure!.status = error.status;
  return result;
}
function cloudNetwork(probe: ProbeResult) {
  return Array.isArray(probe.destinations) ? summarize(probe.destinations.map(host => [host, undefined])) : undefined;
}

export class SandcoverySandbox implements Sandbox {
  readonly name = "Sandcovery";
  private readonly key: string;
  private readonly base = "https://www.sandcovery.com/api/v1";
  constructor(key: string) { this.key = key; }
  async run(input: SandboxRequest, progress?: Stage): Promise<RunResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    let path: string | undefined;
    let readyMs: number | undefined;
    let cleanup: RunResult["cleanup"] = "unknown";
    let probe: ProbeResult;
    let stage = "sandbox_start";
    try {
      const idempotency = { "Idempotency-Key": randomUUID() };
      const spec = { slug: "sandcovery/2x4:fastest", ttl_seconds: 240,
        egress: { mode: "allowlist", destinations: destinations(input.target, input.extraHosts) } };
      const create = () => cloud(this.base, this.key, "/sandboxes", "POST", spec, idempotency, 55_000);
      let created: Json;
      try { created = await create(); } catch (error) {
        if (error instanceof ProviderError) throw error;
        created = await create();
      }
      if (!/^sbx_[a-zA-Z0-9_-]+$/.test(created.id ?? "")) throw new Error("Invalid sandbox response.");
      path = "/sandboxes/" + created.id;
      if (created.status !== "running" || created.egress?.mode !== "allowlist") {
        throw new Error("Sandbox policy unavailable.");
      }
      readyMs = elapsed();
      progress?.("sandbox_ready", readyMs);
      stage = "sandbox_exec";
      const result = await cloud(this.base, this.key, path + "/exec", "POST", {
        command: await cloudCommand(input), timeout_seconds: 105,
      });
      probe = digestReport(result.stdout ?? "");
    } catch (error) {
      probe = cloudError(stage, error);
      if (!path && error instanceof ProviderError && error.status < 500) cleanup = "not_created";
    } finally {
      if (path) {
        try { await cloud(this.base, this.key, path, "DELETE", undefined, undefined, 15_000); cleanup = "destroyed"; }
        catch { cleanup = "failed"; }
      }
    }
    return { probe, ms: elapsed(), readyMs, cleanup, network: cloudNetwork(probe),
      networkMethod: "Successful connections through the guest HTTPS proxy. Direct traffic and gateway-side requests are outside this view." };
  }
}

export class BoxLiteCloudSandbox implements Sandbox {
  readonly name = "BoxLite Cloud";
  private readonly key: string;
  private readonly image: string;
  private readonly base = "https://api.boxlite.ai/v1";
  constructor(key: string, image: string) { this.key = key; this.image = image; }
  async run(input: SandboxRequest, progress?: Stage): Promise<RunResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const name = "probe-" + randomUUID();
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
      }, { "Idempotency-Key": name }, 45_000);
      if (!/^[a-zA-Z0-9_-]{1,150}$/.test(box.id ?? "")) throw new Error("Invalid sandbox response.");
      path = "/boxes/" + box.id;
      await cloud(this.base, this.key, path + "/start", "POST", undefined, undefined, 45_000);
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
