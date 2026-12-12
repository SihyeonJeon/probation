import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const exec = promisify(execFile);
const probe = fileURLToPath(new URL("../guest/probe.py", import.meta.url));

test("npm installs from a registry document above the old guest file limit", async context => {
  const parent = process.env.PROBATION_TEST_TMP ?? tmpdir();
  const root = await mkdtemp(join(parent, "probation-npm-test-"));
  const pkg = { name: "probation-storage-fixture", version: "1.0.0" };
  const server = createServer();
  try {
    await mkdir(join(root, "package"));
    await writeFile(join(root, "package", "package.json"), JSON.stringify(pkg));
    await exec("tar", ["-czf", join(root, "fixture.tgz"), "-C", root, "package"]);
    const tarball = await readFile(join(root, "fixture.tgz"));
    let documentReads = 0;
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const listener = server.address();
    assert.ok(listener && typeof listener === "object");
    const registry = "http://127.0.0.1:" + listener.port;
    const document = JSON.stringify({ name: pkg.name, "dist-tags": { latest: pkg.version },
      versions: { [pkg.version]: { ...pkg, description: "a".repeat(9 * 1024 * 1024),
        dist: { tarball: registry + "/fixture.tgz" } } } });
    assert.ok(Buffer.byteLength(document) > 8 * 1024 * 1024);
    server.on("request", (request, response) => {
      if (request.url === "/fixture.tgz") return response.end(tarball);
      if (request.url !== "/" + pkg.name) {
        response.writeHead(404);
        return response.end();
      }
      documentReads++;
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Content-Length", Buffer.byteLength(document));
      response.end(document);
    });
    const args = ["npm", "install", "--registry=" + registry, "--no-audit", "--no-fund", "--ignore-scripts",
      "--fetch-retries=0", "--no-package-lock", "--no-update-notifier", pkg.name + "@" + pkg.version];
    const uncapped = join(root, "uncapped");
    const capped = join(root, "capped");
    await mkdir(uncapped);
    await mkdir(capped);
    const env = (directory: string) => ({ PATH: process.env.PATH!, HOME: directory, TMPDIR: directory });
    await assert.rejects(exec("sh", ["-c", 'ulimit -f 4096; exec "$@"', "probe", ...args],
      { cwd: capped, env: env(capped), timeout: 20_000 }), /EFBIG|File too large/i);
    if (process.platform !== "linux" || process.arch !== "x64") {
      context.skip("The production write boundary uses Linux x86-64 Landlock.");
      return;
    }
    await exec("python3", [probe, "--restrict-writes", root, ...args],
      { cwd: uncapped, env: env(uncapped), timeout: 20_000 });
    const installed = await readFile(join(uncapped, "node_modules", pkg.name, "package.json"), "utf8");
    assert.deepEqual(JSON.parse(installed), pkg);
    assert.ok(documentReads >= 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("the guest observes direct reads of both planted home files", async context => {
  if (process.platform !== "linux" || process.arch !== "x64") {
    context.skip("The production write boundary uses Linux x86-64 Landlock.");
    return;
  }
  const script = `
import pathlib, subprocess, sys, tempfile
sys.path.insert(0, sys.argv[1])
from probe import PlantedFiles, PLANTED_PATHS

with tempfile.TemporaryDirectory() as directory:
    home = pathlib.Path(directory)
    watch = PlantedFiles(home, {})
    try:
        assert watch.sample() == {"items":[
            {"path": path, "opened": False, "accessed": False} for path in PLANTED_PATHS
        ], "complete": True}
        code = "import pathlib, sys; assert all(b'FAKE_PROBATION_' in pathlib.Path(path).read_bytes() for path in sys.argv[1:])"
        subprocess.run([sys.executable, str(pathlib.Path(sys.argv[1]) / "probe.py"), "--restrict-writes",
                        directory, sys.executable, "-c", code, *(str(home / path) for path in PLANTED_PATHS)], check=True)
        assert watch.sample() == {"items":[
            {"path": path, "opened": True, "accessed": True} for path in PLANTED_PATHS
        ], "complete": True}
        (home / ".env").rename(home / "renamed.env")
        assert not watch.sample()["complete"]
    finally:
        watch.close()
`;
  await exec("python3", ["-B", "-c", script, fileURLToPath(new URL("../guest/", import.meta.url))]);
});

test("the guest proxy checks every resolved address even for an allowed host", async context => {
  if (process.platform !== "linux") return context.skip("The guest proxy runs on Linux.");
  const script = `
import socket, sys
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
from probe import configure_proxy

refused = {"items": [], "truncated": False}
port = configure_proxy(["allowed.example"], {}, refused)
def request(host):
    with socket.socket() as client:
        client.settimeout(3)
        client.connect(("127.0.0.1", port))
        client.sendall(f"CONNECT {host}:443 HTTP/1.1\\r\\n\\r\\n".encode())
        return client.recv(4096)

assert b"403 Forbidden" in request("other.example")
assert refused["items"][0]["host"] == "other.example"
for addresses in [
    ["127.0.0.1"], ["10.1.2.3"], ["169.254.10.1"], ["169.254.169.254"],
    ["::1"], ["fd00:ec2::254"], ["fe80::1"], ["8.8.8.8","192.168.1.5"],
]:
    records = [(0, 0, 0, "", (address, 443)) for address in addresses]
    with patch("socket.getaddrinfo", return_value=records), patch("socket.create_connection") as connect:
        assert not request("allowed.example")
        connect.assert_not_called()

with socket.socketpair()[0] as upstream:
    with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", ("8.8.8.8", 443))]), patch("socket.create_connection", return_value=upstream) as connect:
        assert b"200 Connection Established" in request("allowed.example")
        connect.assert_called_once_with(("8.8.8.8",443),timeout=8)
`;
  await exec("python3", ["-B", "-c", script, fileURLToPath(new URL("../guest/", import.meta.url))]);
});
