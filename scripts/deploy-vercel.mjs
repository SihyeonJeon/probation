import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const [name, ...flags] = process.argv.slice(2);
if (!name || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(name) ||
    flags.some(flag => !["--deploy", "--production"].includes(flag)) ||
    (flags.includes("--production") && !flags.includes("--deploy"))) {
  process.stderr.write("Usage: node scripts/deploy-vercel.mjs PROJECT [--deploy [--production]]\n");
  process.exit(2);
}
const git = (args, encoding) => execFileSync("git", args, { cwd, encoding, maxBuffer: 8 * 1024 * 1024 });
const commit = git(["rev-parse", "HEAD"], "utf8").trim();
const required = new Set(["package.json", "package-lock.json", "tsconfig.json", "vercel.json", "README.md", "LICENSE", "records/evidence.json", "records/demo-index.json", "records/survey.json", "records/survey-results.json"]);
const runtime = /^(?:api|src|guest|views)\/[a-zA-Z0-9_./-]+\.(?:ts|js|py|html|css|sh)$/;
const listing = git(["ls-tree", "-rz", "--full-tree", commit], "utf8").split("\0").filter(Boolean);
const files = [];
for (const entry of listing) {
  const [meta, file] = entry.split("\t");
  if (!required.has(file) && !runtime.test(file) && !/^records\/[a-f0-9-]+(?:\.recheck)?\.json$/.test(file) && file !== "guest/init") continue;
  if (!/^100[67]\d\d blob [0-9a-f]+$/.test(meta)) throw new Error("Only ordinary committed files can be deployed.");
  const data = git(["show", commit + ":" + file]);
  files.push({ file, data: data.toString("base64"), encoding: "base64" });
  required.delete(file);
}
if (required.size || !files.some(file => file.file === "api/index.ts")) throw new Error("The commit lacks deployment files.");
const request = { name, project: name, files, ...(flags.includes("--production") ? { target: "production" } : {}) };
const body = JSON.stringify(request);
if (Buffer.byteLength(body) >= 7.5 * 1024 * 1024) throw new Error("Deployment payload exceeds the broker allowance.");
if (!flags.includes("--deploy")) {
  console.log(JSON.stringify({ method: "POST", path: "/v13/deployments", project: name, commit,
    bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex"),
    files: files.map(file => file.file), mode: "dry-run" }, null, 2));
  process.exit(0);
}
function broker(method, path, input) {
  const result = spawnSync("competition-vercel", [method, path], { cwd, input, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error("The Vercel broker declined or could not complete the request.");
  const output = JSON.parse(result.stdout);
  if (output.error) throw new Error("Vercel returned an error.");
  return output;
}
const existing = broker("GET", "/v9/projects/" + name);
if (!existing.id || existing.name !== name) throw new Error("The named project must already exist and be assigned to this worker.");
const response = broker("POST", "/v13/deployments", body);
console.log(JSON.stringify({ id: response.id, url: response.url, readyState: response.readyState }, null, 2));
