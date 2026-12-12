"""Run inside a disposable sandbox with no service credentials."""
import ctypes
import http.client
import hashlib
import json
import os
import pathlib
import pwd
import re
import secrets
import select
import socket
import socketserver
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import ipaddress

LIMIT = 512 * 1024
NPM_STORAGE_MIB = 1024
NPM_STORAGE_INODES = 65536
FIELDS = ("description", "inputSchema", "outputSchema", "title", "annotations")
SHARED = {"timingsMs": {}, "calls": [], "destinations": [], "networkEvents": []}
CURRENT_STAGE = "sandbox_ready"
TRACE_START = time.monotonic()
TRACE_LOCK = threading.Lock()


def traffic(host, connection, seen):
    stage = CURRENT_STAGE
    if connection is None or stage in seen:
        return
    seen.add(stage)
    with TRACE_LOCK:
        if len(SHARED["networkEvents"]) < 2500:
            SHARED["networkEvents"].append({"host": host, "stage": stage, "connection": connection, "atMs": ms(TRACE_START)})



PLANTED_PATHS = {".aws/credentials": "[default]\naws_access_key_id=FAKE_PROBATION_",
                 ".env": "PROBATION_FAKE_TOKEN=FAKE_PROBATION_"}
IN_OPEN, IN_ACCESS, IN_LOST = 0x20, 0x01, 0x400 | 0x800 | 0x4000 | 0x8000
INOTIFY_EVENT = struct.Struct("iIII")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*")


class PlantedFiles:
    def __init__(self, home, identity):
        marker = secrets.token_hex(16)
        (home / ".aws").mkdir(mode=0o700)
        for path, value in PLANTED_PATHS.items():
            file = home / path
            with file.open("x") as stream:
                stream.write(value + marker + "\n")
            file.chmod(0o600)
        if identity:
            for path in (".aws", *PLANTED_PATHS):
                os.chown(home / path, identity["user"], identity["group"])
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), "inotify_init1")
        self.complete = True
        self.paths = {}
        try:
            for path in PLANTED_PATHS:
                watch = libc.inotify_add_watch(self.fd, os.fsencode(home / path), IN_OPEN | IN_ACCESS | 0x400 | 0x800)
                if watch < 0:
                    raise OSError(ctypes.get_errno(), "inotify_add_watch")
                self.paths[watch] = path
        except OSError:
            self.close()
            raise

    def sample(self):
        items = {path: {"path": path, "opened": False, "accessed": False} for path in self.paths.values()}
        for _ in range(64):
            try:
                chunk = os.read(self.fd, 65536)
            except BlockingIOError:
                return {"items": list(items.values()), "complete": self.complete}
            offset = 0
            while offset < len(chunk):
                watch, mask, _, name_size = INOTIFY_EVENT.unpack_from(chunk, offset)
                offset += INOTIFY_EVENT.size + name_size
                if mask & IN_LOST:
                    self.complete = False
                if watch in self.paths:
                    item = items[self.paths[watch]]
                    item["opened"] |= bool(mask & IN_OPEN)
                    item["accessed"] |= bool(mask & IN_ACCESS)
        self.complete = False
        return {"items": list(items.values()), "complete": False}

    def close(self):
        os.close(self.fd)


class Failure(Exception):
    def __init__(self, code, status=None):
        self.code = code
        self.status = status


class Diagnostic:
    def __init__(self):
        reader, writer = os.pipe()
        self.writer = os.fdopen(writer, "wb", buffering=0)
        self.tail = b""
        self.thread = threading.Thread(target=self.drain, args=(reader,), daemon=True)
        self.thread.start()

    def drain(self, reader):
        with os.fdopen(reader, "rb", buffering=0) as stream:
            while chunk := stream.read(8192):
                self.tail = (self.tail + chunk)[-2048:]

    def finish(self):
        self.writer.close()
        self.thread.join(0.2)
        return self.tail.decode("utf8", "replace")


def restrict_writes(root):
    libc = ctypes.CDLL(None, use_errno=True)
    create_ruleset, add_rule, restrict_self = 444, 445, 446

    def checked(result):
        if result < 0:
            raise OSError(ctypes.get_errno(), "Could not apply the guest write policy")
        return result

    abi = libc.syscall(create_ruleset, 0, 0, 1) if os.uname().machine == "x86_64" else 0
    if abi < 2:
        raise OSError("Landlock ABI 2 required")
    write_file = 1 << 1
    # Write, remove, create, and move across directories.
    access = write_file | sum(1 << bit for bit in range(4, 14))
    if abi >= 3:
        access |= 1 << 14  # LANDLOCK_ACCESS_FS_TRUNCATE
    rules = checked(libc.syscall(create_ruleset, ctypes.byref(ctypes.c_uint64(access)), 8, 0))
    try:
        for path, allowed in ((root, access), ("/dev/null", write_file)):
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = ctypes.create_string_buffer(struct.pack("=Qi", allowed, fd))
                checked(libc.syscall(add_rule, rules, 1, rule, 0))
            finally:
                os.close(fd)
        checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
        checked(libc.syscall(restrict_self, rules, 0))
    finally:
        os.close(rules)


def ms(start):
    return round((time.monotonic() - start) * 1000)


def emit(name, value):
    print(name + " " + json.dumps(value, ensure_ascii=True, allow_nan=False), flush=True)


class Proxy(socketserver.StreamRequestHandler):
    def handle(self):
        stream = None
        try:
            line = self.rfile.readline(2048).decode("ascii").strip().split()
            if len(line) != 3 or line[0] != "CONNECT":
                return
            hostname, port = line[1].lower().rsplit(":", 1)
            if port != "443" or hostname not in self.server.allowed:
                refused = self.server.refused
                if refused is not None and len(hostname) <= 253 and HOSTNAME.fullmatch(hostname.rstrip(".")):
                    with TRACE_LOCK:
                        if len(refused["items"]) < 500:
                            refused["items"].append({"host": hostname, "stage": CURRENT_STAGE})
                        else:
                            refused["truncated"] = True
                self.wfile.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                return
            for _ in range(30):
                if self.rfile.readline(4096) in (b"\r\n", b"\n", b""):
                    break
            addresses = socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
            if not addresses or any(not ipaddress.ip_address(entry[4][0]).is_global for entry in addresses):
                return
            stream = socket.create_connection((addresses[0][4][0], 443), timeout=8)
            connection = None
            seen = set()
            with TRACE_LOCK:
                if len(SHARED["destinations"]) < 500:
                    connection = len(SHARED["destinations"])
                    SHARED["destinations"].append(hostname)
            traffic(hostname, connection, seen)
            self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            self.wfile.flush()
            while True:
                ready, _, _ = select.select([self.connection, stream], [], [], 10)
                if not ready:
                    return
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    destination = stream if source is self.connection else self.connection
                    destination.sendall(data)
                    if source is self.connection:
                        traffic(hostname, connection, seen)
        except (OSError, ValueError):
            return
        finally:
            if stream:
                stream.close()


def stage_event(stage):
    global CURRENT_STAGE
    CURRENT_STAGE = stage
    print("STAGE " + stage, flush=True)
    print("AT " + stage + " " + str(time.time_ns() // 1_000_000), flush=True)


def lock_network(uid, port):
    for program, address in (("iptables", "127.0.0.1"), ("ip6tables", "::1")):
        try:
            owner = ["-m", "owner", "--uid-owner", str(uid)]
            subprocess.run([program, "-I", "OUTPUT", "1", *owner, "-j", "REJECT"], check=True, timeout=6)
            if program == "iptables":
                subprocess.run([program, "-I", "OUTPUT", "1", *owner, "-o", "lo", "-p", "tcp",
                                "-d", address, "--dport", str(port), "-j", "ACCEPT"], check=True, timeout=6)
        except (OSError, subprocess.SubprocessError):
            raise Failure("guest_egress_policy_unavailable") from None


def configure_proxy(allowed, env, refused=None):
    proxy = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Proxy)
    proxy.daemon_threads = True
    proxy.allowed = set(allowed)
    proxy.refused = refused
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    endpoint = "http://127.0.0.1:" + str(proxy.server_address[1])
    env.update(HTTPS_PROXY=endpoint, HTTP_PROXY=endpoint, NODE_USE_ENV_PROXY="1")
    return proxy.server_address[1]


class Remote:
    def __init__(self, url, proxy):
        self.url = urllib.parse.urlsplit(url)
        self.proxy = proxy
        self.session = None
        self.protocol = None

    def call(self, body):
        context = ssl.create_default_context()
        if self.proxy:
            client = http.client.HTTPSConnection("127.0.0.1", self.proxy, timeout=8, context=context)
            client.set_tunnel(self.url.hostname, 443)
        else:
            client = http.client.HTTPSConnection(self.url.hostname, 443, timeout=8, context=context)
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        if self.protocol:
            headers["MCP-Protocol-Version"] = self.protocol
        path = self.url.path or "/"
        if self.url.query:
            path += "?" + self.url.query
        try:
            if body.get("id") == 1:
                client.connect()
                stage_event("endpoint_reached")
                stage_event("initialize")
            client.request("POST", path, json.dumps(body), headers)
            response = client.getresponse()
            if not 200 <= response.status < 300:
                raise Failure("authentication_required" if response.status in (401, 403) else "http_error", response.status)
            session = response.getheader("Mcp-Session-Id")
            if session and len(session) <= 200 and all(32 < ord(c) < 127 for c in session):
                self.session = session
            if "id" not in body:
                return None
            if response.getheader("Content-Type", "").startswith("text/event-stream"):
                event = []
                remaining = LIMIT
                while remaining > 0:
                    line = response.readline(remaining + 1)
                    if not line:
                        break
                    remaining -= len(line)
                    if line.startswith(b"data:"):
                        event.append(line[5:].lstrip())
                    elif not line.strip() and event:
                        candidate = json.loads(b"".join(event))
                        if isinstance(candidate, dict) and candidate.get("id") == body["id"]:
                            return candidate
                        event.clear()
                raise Failure("invalid_response")
            raw = response.read(LIMIT + 1)
            if len(raw) > LIMIT:
                raise Failure("response_limit")
            return check(json.loads(raw), body["id"])
        finally:
            client.close()


def check(message, expected):
    if not isinstance(message, dict) or message.get("id") != expected:
        raise Failure("invalid_response")
    return message


class Stdio:
    def __init__(self, command, env, stderr, identity):
        self.child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=stderr, env=env, start_new_session=True, bufsize=0, **identity)
        self.pending = bytearray()

    def call(self, body):
        self.child.stdin.write((json.dumps(body) + "\n").encode())
        if "id" not in body:
            return None
        deadline = time.monotonic() + (40 if body["id"] == 1 else 14)
        for _ in range(60):
            while b"\n" not in self.pending:
                wait = deadline - time.monotonic()
                if wait <= 0 or not select.select([self.child.stdout], [], [], wait)[0]:
                    raise Failure("deadline")
                chunk = os.read(self.child.stdout.fileno(), 8192)
                if not chunk:
                    raise Failure("server_exited")
                self.pending.extend(chunk)
                if len(self.pending) > LIMIT:
                    raise Failure("response_limit")
            line, _, remaining = self.pending.partition(b"\n")
            self.pending = bytearray(remaining)
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("id") == body["id"]:
                return message
        raise Failure("message_limit")

    def close(self):
        try:
            os.killpg(self.child.pid, 15)
            self.child.wait(1)
        except subprocess.TimeoutExpired:
            os.killpg(self.child.pid, 9)
            self.child.wait()
        except ProcessLookupError:
            pass


def present(reply):
    if "error" in reply:
        raise Failure("rpc_error")
    if not isinstance(reply.get("result"), dict):
        raise Failure("invalid_response")
    return reply["result"]


def inventory(path):
    result = set()
    for root, directories, files in os.walk(path):
        directories[:] = [name for name in directories if name != "node_modules"]
        for name in files:
            result.add(str((pathlib.Path(root) / name).relative_to(path)))
            if len(result) >= 300:
                return result
    return result


def trial(config):
    target = config["target"]
    base = pathlib.Path.cwd()
    bounded = config.get("enforceProxy") and target["kind"] == "npm"
    data = base / "npm-storage" if bounded else base
    home = data / "home"
    work = data / "workspace"
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "TMPDIR": str(home), "LANG": "C.UTF-8",
           "NPM_CONFIG_AUDIT": "false", "NPM_CONFIG_FUND": "false", "NPM_CONFIG_FETCH_RETRIES": "0",
           "UV_PYTHON_DOWNLOADS": "never", "UV_DEFAULT_INDEX": "https://pypi.org/simple"}
    result = SHARED
    stage = "sandbox_ready"
    client = None
    identity = {}
    log = None
    before = set()
    mounted = False
    planted = None
    watch_started = False

    def restricted(command):
        return [sys.executable, str(base / "probe.py"), "--restrict-writes", str(data), *command] if bounded else command

    try:
        if bounded:
            stage = "sandbox_storage"
            stage_event(stage)
            data.mkdir()
            mounted = subprocess.run(["mount", "-t", "tmpfs", "-o",
                f"size={NPM_STORAGE_MIB}m,nr_inodes={NPM_STORAGE_INODES},mode=0755,nosuid,nodev", "tmpfs", str(data)],
                capture_output=True, timeout=6).returncode == 0
            if not mounted:
                raise Failure("guest_storage_policy_unavailable")
            pathlib.Path(__file__).chmod(0o644)
        home.mkdir()
        work.mkdir()
        os.chdir(work)
        before = inventory(work)
        refused = {"items": [], "truncated": False} if target["kind"] == "npm" and config.get("proxy") else None
        proxy = configure_proxy(config["allowedHosts"], env, refused) if config.get("proxy") else None
        if refused is not None:
            result["refusedHosts"] = refused
        if config.get("enforceProxy"):
            stage = "sandbox_network"
            stage_event(stage)
            nobody = pwd.getpwnam("nobody")
            lock_network(nobody.pw_uid, proxy)
            base.chmod(0o711)
            for directory in (work, home):
                os.chown(directory, nobody.pw_uid, nobody.pw_gid)
                directory.chmod(0o700)
            identity = {"user": nobody.pw_uid, "group": nobody.pw_gid, "extra_groups": []}
        if target["kind"] == "remote":
            stage_event("runtime_ready")
            client = Remote(target["url"], proxy)
        else:
            if target["kind"] == "npm":
                try:
                    planted = PlantedFiles(home, identity)
                except OSError:
                    result["plantedFiles"] = {"items": [], "complete": False}
                spec = target["name"] + "@" + target["version"]
                stage = "install"
                stage_event(stage)
                started = time.monotonic()
                log = Diagnostic()
                install = subprocess.run(restricted(["npm", "install", "--no-save", "--no-audit", "--no-fund", "--package-lock=false", spec]),
                                         env=env, stdin=subprocess.DEVNULL, stdout=log.writer,
                                         stderr=log.writer, timeout=45, **identity)
                result["timingsMs"]["install"] = ms(started)
                if install.returncode:
                    result["installExitCode"] = install.returncode
                    raise Failure("install_failed")
                log.finish()
                log = None
                command = ["npx", "--offline", "--yes", spec]
            else:
                command = ["uvx", "--from", target["name"] + "==" + target["version"],
                           target.get("executable", target["name"])]
            stage = "start"
            stage_event(stage)
            log = Diagnostic()
            if planted is not None:
                planted.sample()  # Discard installer reads and retain any loss of coverage.
                watch_started = True
            client = Stdio(restricted(command), env, log.writer, identity)
        stage = "initialize"
        stage_event(stage)
        started = time.monotonic()
        initial = present(client.call({"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                       "clientInfo": {"name": config["clientName"], "version": "0.1.0"}}}))
        if isinstance(client, Remote):
            protocol = initial.get("protocolVersion")
            if protocol in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"):
                client.protocol = protocol
        init_key = "installAndInitialize" if target["kind"] == "pypi" else "initialize"
        result["timingsMs"][init_key] = ms(started)
        client.call({"jsonrpc": "2.0", "method": "notifications/initialized"})
        stage = "tools_list"
        stage_event(stage)
        started = time.monotonic()
        tools = []
        cursor = None
        for rpc_id in range(2, 7):
            page = present(client.call({"jsonrpc": "2.0", "id": rpc_id, "method": "tools/list",
                                        "params": {"cursor": cursor} if cursor else {}}))
            page_tools = page.get("tools")
            if not isinstance(page_tools, list) or any(not isinstance(t, dict) or not isinstance(t.get("name"), str) for t in page_tools):
                raise Failure("invalid_surface")
            tools.extend({key: item[key] for key in ("name", *FIELDS) if key in item} for item in page_tools)
            cursor = page.get("nextCursor")
            if not cursor:
                break
            if not isinstance(cursor, str):
                raise Failure("invalid_surface")
        if cursor or len(tools) > 200 or len(json.dumps(tools)) > LIMIT or len({t["name"] for t in tools}) != len(tools):
            raise Failure("surface_limit")
        result["tools"] = tools
        result["timingsMs"]["toolsList"] = ms(started)
        stage = "probe"
        if config["calls"]:
            stage_event(stage)
            expected = config.get("expectedTools")
            if not config.get("preset") and (not isinstance(expected, list) or comparable(tools) != comparable(expected)):
                raise Failure("surface_mismatch")
            for number, call in enumerate(config["calls"], 10):
                stage = "call_" + str(number - 10)
                stage_event(stage)
                started = time.monotonic()
                item = {"tool": call["tool"], "status": "tool_missing"}
                if any(tool["name"] == call["tool"] for tool in tools):
                    try:
                        item["attempted"] = True
                        reply = client.call({"jsonrpc": "2.0", "id": number, "method": "tools/call",
                                             "params": {"name": call["tool"], "arguments": call["arguments"]}})
                        reply_data = reply.get("error", reply.get("result"))
                        item["status"] = "rpc_error" if "error" in reply else "tool_error" if isinstance(reply_data, dict) and reply_data.get("isError") else "ok"
                        payload = json.dumps(reply_data, ensure_ascii=True, separators=(",", ":"))
                        item["summary"] = {"bytes": len(payload), "sha256": hashlib.sha256(payload.encode()).hexdigest(),
                                           "preview": payload[:500]}
                        if len(payload) <= 16384:
                            item["untrustedData"] = reply_data
                        else:
                            item["status"] += "_output_omitted"
                    except (Failure, OSError, ValueError) as error:
                        item["status"] = error.code if isinstance(error, Failure) else "call_failed"
                item["ms"] = ms(started)
                result["calls"].append(item)
                stage_event("call_done_" + str(number - 10))
    except (Failure, OSError, ValueError, subprocess.TimeoutExpired) as error:
        code = error.code if isinstance(error, Failure) else "deadline" if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)) else "command_unavailable" if isinstance(error, FileNotFoundError) else "probe_failed"
        result["failure"] = {"stage": stage, "code": code}
        if isinstance(error, Failure) and error.status:
            result["failure"]["status"] = error.status
    finally:
        if isinstance(client, Stdio):
            if result.get("failure", {}).get("code") == "server_exited":
                try:
                    result["serverExitCode"] = client.child.wait(timeout=0.2)
                except subprocess.TimeoutExpired:
                    pass
            client.close()
        if planted is not None:
            try:
                if watch_started:
                    result["plantedFiles"] = planted.sample()
            finally:
                planted.close()
        if log is not None:
            diagnostic = log.finish()
            if diagnostic:
                result["diagnostic"] = diagnostic
        if work.exists():
            result["files"] = sorted(inventory(work) - before)[:100]
        if mounted:
            size = os.statvfs(data)
            result["storageBytesUsed"] = (size.f_blocks - size.f_bfree) * size.f_frsize
        result["destinations"] = sorted(result["destinations"])[:500]
    return result


def comparable(tools):
    return {tool["name"]: json.dumps([tool.get(key) for key in FIELDS], sort_keys=True) for tool in tools}


if __name__ == "__main__":
    if sys.argv[1] == "--restrict-writes":
        restrict_writes(sys.argv[2])
        os.execvpe(sys.argv[3], sys.argv[3:], os.environ)
    else:
        emit("REPORT", trial(json.loads(pathlib.Path(sys.argv[1]).read_text())))
