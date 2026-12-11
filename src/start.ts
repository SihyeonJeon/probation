import { createServer } from "node:http";
import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Core } from "./core.ts";
import { handler } from "./http.ts";
import { IndexClient } from "./index-client.ts";
import { host, id } from "./model.ts";
import { BoxLiteCloudSandbox, QemuSandbox, SandcoverySandbox } from "./sandbox.ts";
import { FileStore } from "./store.ts";

const env = process.env;
const port = Number(env.PORT ?? 3000);
const provider = env.SANDBOX_PROVIDER ?? "qemu";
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
const sandbox = provider === "qemu" ? new QemuSandbox(env.QEMU_ASSETS ?? "/tmp/agent-stack-vm-" + process.getuid?.())
  : provider === "sandcovery" ? new SandcoverySandbox(required("SANDCOVERY_API_KEY"))
    : provider === "boxlite" ? new BoxLiteCloudSandbox(required("BOXLITE_API_KEY"), required("BOXLITE_IMAGE")) : null;
if (!sandbox) throw new Error("Choose qemu, sandcovery or boxlite.");
const receiptKey = env.RECEIPT_KEY_FILE ? createPrivateKey(await readFile(env.RECEIPT_KEY_FILE)) : undefined;
if (receiptKey && receiptKey.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 requester key.");
const receiptRequester = env.RECEIPT_REQUESTER_ID ? id.parse(env.RECEIPT_REQUESTER_ID) : undefined;
const submitReceipts = env.SUBMIT_RECEIPTS === "1";
if (submitReceipts && (!receiptKey || !receiptRequester || !env.WELLKNOWN_API_KEY)) {
  throw new Error("Receipt submission needs a requester record, requester key and Wellknown API key.");
}
const core = new Core({ index: new IndexClient({ key: env.WELLKNOWN_API_KEY }), sandbox,
  store: new FileStore(env.TRIAL_DATA_DIR ?? ".data"), publicUrl, receiptKey, receiptRequester, submitReceipts,
  extraHosts: new Set((env.TRIAL_EXTRA_HOSTS ?? "").split(",").filter(Boolean).map(value => host.parse(value))) });
const server = createServer(handler(core, { publicUrl, sampleId: env.SAMPLE_TRIAL_ID,
  trialKey: env.TRIAL_TOKEN, reviewKey: env.REVIEW_TOKEN,
  publicTrials: new Set((env.PUBLIC_DEMO_CANDIDATES ?? "").split(",").filter(Boolean).map(value => id.parse(value))) }));
server.listen(port, listen, () => console.log("Listening on " + publicUrl));
