import { join } from "node:path";
import { createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile, link, unlink } from "node:fs/promises";
import { Core, defaultSandboxHourlyCap } from "./core.ts";
import { handler } from "./http.ts";
import { IndexClient, PRESET_NEEDS } from "./index-client.ts";
import { host, id } from "./model.ts";
import { BoxLiteCloudSandbox, QemuSandbox, SandcoverySandbox } from "./sandbox.ts";
import { FileStore } from "./store.ts";
import { BlobStore } from "./blob-store.ts";
import { RecordedStore } from "./recorded-store.ts";
import { RuntimeStore } from "./runtime-store.ts";
import { z } from "zod";
import { trialInput } from "./model.ts";
import { remoteGateway } from "./remote-gateway.ts";

export async function createService(env = process.env, serverless = false) {
  const port = Number(env.PORT ?? 3000);
  const provider = env.SANDBOX_PROVIDER ?? (env.SANDCOVERY_API_KEY ? "sandcovery" : "qemu");
  const listen = env.LISTEN_HOST ?? "127.0.0.1";
  const publicUrl = new URL(env.PUBLIC_URL ?? (env.VERCEL_URL ? "https://" + env.VERCEL_URL : "http://127.0.0.1:" + port)).origin;
  if (provider === "qemu" && (!["localhost", "127.0.0.1", "::1"].includes(listen) || !["localhost","127.0.0.1","[::1]"].includes(new URL(publicUrl).hostname))) {
    throw new Error("QEMU is available on a loopback address for development.");
  }
  function required(name: string) {
    const value = env[name];
    if (!value) throw new Error(name + " is required.");
    return value;
  }
  function providerBase(setting: string | undefined, origin: string, suffix = "/api/v1") {
    if (!setting) return undefined;
    const value = new URL(setting);
    if (value.origin !== origin || value.username || value.password || value.search || value.hash) {
      throw new Error("Use the official sandbox API origin.");
    }
    return value.origin + (value.pathname === "/" ? suffix : value.pathname.replace(/\/$/, ""));
  }
  const sandbox = provider === "qemu" ? new QemuSandbox(env.QEMU_ASSETS ?? "/tmp/agent-stack-vm-" + process.getuid?.())
    : provider === "sandcovery" ? new SandcoverySandbox(required("SANDCOVERY_API_KEY"), {
        base: providerBase(env.SANDCOVERY_API_BASE, "https://www.sandcovery.com"),
        freeEc2: env.SANDCOVERY_EGRESS !== "provider",
      })
      : provider === "boxlite" ? new BoxLiteCloudSandbox(required("BOXLITE_API_KEY"), required("BOXLITE_IMAGE"),
        providerBase(env.BOXLITE_API_BASE, "https://api.boxlite.ai", "/v1")) : null;
  if (!sandbox) throw new Error("Choose qemu, sandcovery or boxlite.");
  const storeDirectory = env.TRIAL_DATA_DIR ?? ".data";
  async function localKey() {
    const keyPath = join(storeDirectory, ".requester.pem");
    try { return createPrivateKey(await readFile(keyPath)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(storeDirectory, { recursive: true, mode: 0o700 });
    const pending = join(storeDirectory, "." + randomUUID() + ".pem");
    const { privateKey } = generateKeyPairSync("ed25519");
    try {
      await writeFile(pending, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
      await link(pending, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally { await unlink(pending).catch(() => {}); }
    return createPrivateKey(await readFile(keyPath));
  }
  if (serverless && (provider === "qemu" || (!env.BLOB_READ_WRITE_TOKEN &&
    (!env.TRIAL_DATA_DIR?.startsWith("/tmp/") || env.TRIAL_DATA_DIR.split("/").includes(".."))))) {
    throw new Error("A cloud sandbox and a private Blob token or temporary directory are required.");
  }
  const receiptKey = env.RECEIPT_PRIVATE_KEY ? createPrivateKey(env.RECEIPT_PRIVATE_KEY)
    : env.RECEIPT_KEY_FILE ? createPrivateKey(await readFile(env.RECEIPT_KEY_FILE))
    : provider === "qemu" ? await localKey() : undefined;
  if (receiptKey && receiptKey.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 requester key.");
  const receiptRequester = env.RECEIPT_REQUESTER_ID ? id.parse(env.RECEIPT_REQUESTER_ID) : undefined;
  const submitReceipts = env.SUBMIT_RECEIPTS === "1";
  if (submitReceipts && (!receiptKey || !receiptRequester || !env.WELLKNOWN_API_KEY)) {
    throw new Error("Receipt submission needs a requester record, requester key and Wellknown API key.");
  }
  const demoId = "ag_zx2htndvngrh";
  const weatherId = "ag_a3kkqgdf69zd";
  const publicProbes = z.record(id, trialInput.shape.calls).parse(env.PUBLIC_DEMO_PROBES ? JSON.parse(env.PUBLIC_DEMO_PROBES) : {
    [demoId]: [{ tool: "fetch_url", arguments: { url: "https://example.com/" } }],
    [weatherId]: [{ tool: "forecast", arguments: { place: "Seoul", days: 1 } }],
  });
  const publicHosts = z.record(id, trialInput.shape.extraHosts).parse(env.PUBLIC_DEMO_HOSTS ? JSON.parse(env.PUBLIC_DEMO_HOSTS) : {
    [demoId]: ["gateway.pipeworx.io"],
  });
  const extraHosts = new Set((env.TRIAL_EXTRA_HOSTS ?? "").split(",").filter(Boolean).map(value => host.parse(value)));
  for (const candidate of Object.keys(publicProbes)) for (const hostname of publicHosts[candidate] ?? []) extraHosts.add(hostname);
  const liveStore = env.BLOB_READ_WRITE_TOKEN ? new BlobStore(env.BLOB_READ_WRITE_TOKEN)
    : serverless ? new RuntimeStore(storeDirectory) : new FileStore(storeDirectory);
  const store = await RecordedStore.open(liveStore);
  const configuredNeeds = z.record(z.string(), z.array(id).max(6)).parse(env.PUBLIC_DEMO_NEEDS ? JSON.parse(env.PUBLIC_DEMO_NEEDS) : {
    [PRESET_NEEDS[0]]: [demoId], [PRESET_NEEDS[1]]: [weatherId],
  });
  const preferred = Object.fromEntries(Object.entries(configuredNeeds).map(([need,ids]) =>
    [need.trim().toLowerCase(), ids]));
  const index = new IndexClient({ key: env.WELLKNOWN_API_KEY, store, preferred });
  const warm = async () => {
    for (const need of PRESET_NEEDS) await index.find(need, 6);
  };
  const hourlyCap = z.coerce.number().int().min(1).max(60).parse(env.PUBLIC_DEMO_HOURLY_CAP ?? defaultSandboxHourlyCap);
  const concurrent = z.coerce.number().int().min(1).max(3).parse(env.PUBLIC_DEMO_CONCURRENCY ?? "3");
  const core = new Core({ index, sandbox, store, publicUrl, receiptKey, receiptRequester, submitReceipts, extraHosts,
    maxRunning: concurrent });
  const github = new URL(env.GITHUB_URL ?? "https://github.com/SihyeonJeon/probation");
  if (github && (github.origin !== "https://github.com" || github.username || github.password)) throw new Error("Use a GitHub HTTPS URL.");
  const serve = handler(core, { publicUrl, sampleId: env.SAMPLE_TRIAL_ID ?? store.sampleId, trialKey: env.TRIAL_TOKEN, reviewKey: env.REVIEW_TOKEN,
    offerSecret: env.TRIAL_OFFER_SECRET ?? (serverless ? required("TRIAL_OFFER_SECRET") : undefined), publicProbes, publicHosts, github: github?.href, cronKey: env.CRON_SECRET, warm,
    hourlyCap, remote: remoteGateway(), npmEnabled: provider === "sandcovery" && env.SANDCOVERY_EGRESS !== "provider",
    admitSandbox: liveStore instanceof BlobStore ? () => liveStore.acquireDemo(hourlyCap, concurrent) : undefined });
  return { serve, port, listen, publicUrl, warm };
}
