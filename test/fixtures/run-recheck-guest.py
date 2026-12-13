"""Run the production guest with a local package launcher and loopback upstream."""
import pathlib
import socket
import socketserver
import subprocess
import sys
import threading
import json
from unittest.mock import patch

guest, variant, today, upstream_ip = sys.argv[1:]
sys.path.insert(0, guest)
import probe

resolve = socket.getaddrinfo
connect = socket.create_connection
run = subprocess.run
fixture = pathlib.Path(__file__).with_name("recheck-server.py").resolve()


class LocalUpstream(socketserver.StreamRequestHandler):
    def handle(self):
        if self.rfile.read(len(b"fixture")) == b"fixture":
            self.wfile.write(b"!")


class FixtureStdio(probe.Stdio):
    def __init__(self, command, env, stderr, identity):
        assert command[0] == "npx"
        super().__init__([sys.executable, str(fixture), variant, today], env, stderr, identity)


def fixture_install(command, *args, **kwargs):
    if command[:2] == ["npm", "install"]:
        return subprocess.CompletedProcess(command, 0)
    return run(command, *args, **kwargs)


def fixture_dns(host, port, *args, **kwargs):
    if host == "127.0.0.1":
        return resolve(host, port, *args, **kwargs)
    assert (host, port) == ("recheck.test", 443)
    return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (upstream_ip, port))]


with socketserver.ThreadingTCPServer(("127.0.0.1", 0), LocalUpstream) as server:
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def fixture_connect(address, *args, **kwargs):
        assert address == (upstream_ip, 443)
        return connect(server.server_address, *args, **kwargs)

    with (patch.object(probe, "Stdio", FixtureStdio),
          patch.object(probe.subprocess, "run", fixture_install),
          patch.object(probe.socket, "getaddrinfo", fixture_dns),
          patch.object(probe.socket, "create_connection", fixture_connect)):
        probe.emit("REPORT", probe.trial(json.load(sys.stdin)))
