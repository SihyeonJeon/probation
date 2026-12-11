import { createServer } from "node:http";
import { join } from "node:path";
import { createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile, link, unlink } from "node:fs/promises";
import { Core } from "./core.ts";
import { handler } from "./http.ts";
import { IndexClient } from "./index-client.ts";
import { host, id } from "./model.ts";
import { BoxLiteCloudSandbox, QemuSandbox, SandcoverySandbox } from "./sandbox.ts";
import { FileStore } from "./store.ts";

const env = process.env;
const port = Number(env.PORT ?? 3000);
const provider = env.SANDBOX_PROVIDER ?? (env.SANDCOVERY_API_KEY ? "sandcovery" : "qemu");
const listen = env.LISTEN_HOST ?? "127.0.0.1";
const publicUrl = new URL(env.PUBLIC_URL ?? "http://127.0.0.1:" + port).origin;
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
const receiptKey = env.RECEIPT_KEY_FILE ? createPrivateKey(await readFile(env.RECEIPT_KEY_FILE))
  : provider === "qemu" ? await localKey() : undefined;
if (receiptKey && receiptKey.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 requester key.");
const receiptRequester = env.RECEIPT_REQUESTER_ID ? id.parse(env.RECEIPT_REQUESTER_ID) : undefined;
const submitReceipts = env.SUBMIT_RECEIPTS === "1";
if (submitReceipts && (!receiptKey || !receiptRequester || !env.WELLKNOWN_API_KEY)) {
  throw new Error("Receipt submission needs a requester record, requester key and Wellknown API key.");
}
const core = new Core({ index: new IndexClient({ key: env.WELLKNOWN_API_KEY }), sandbox,
  store: new FileStore(storeDirectory), publicUrl, receiptKey, receiptRequester, submitReceipts,
  extraHosts: new Set((env.TRIAL_EXTRA_HOSTS ?? "").split(",").filter(Boolean).map(value => host.parse(value))) });
const server = createServer(handler(core, { publicUrl, sampleId: env.SAMPLE_TRIAL_ID,
  trialKey: env.TRIAL_TOKEN, reviewKey: env.REVIEW_TOKEN,
  publicTrials: new Set((env.PUBLIC_DEMO_CANDIDATES ?? "").split(",").filter(Boolean).map(value => id.parse(value))) }));
server.listen(port, listen, () => console.log("Listening on " + publicUrl));
