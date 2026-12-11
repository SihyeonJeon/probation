"""Log successful guest forwards and relay only to a public HTTPS address."""
import ipaddress
import os
import select
import socket
import sys
import time

host = sys.argv[1]
try:
    ips = sorted({entry[4][0] for entry in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)})
    if not ips or not all(ipaddress.ip_address(ip).is_global for ip in ips):
        sys.exit(1)
    with socket.create_connection((ips[0], 443), timeout=12) as connection:
        with open(os.environ["TRIAL_EGRESS"], "a") as log:
            log.write(f"{time.time_ns() // 1_000_000}\t{host}\n")
        while True:
            ready, _, _ = select.select([0, connection], [], [], 12)
            if not ready:
                break
            for source in ready:
                data = os.read(0, 65536) if source == 0 else connection.recv(65536)
                if not data:
                    sys.exit(0)
                if source == 0:
                    connection.sendall(data)
                else:
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
except OSError:
    sys.exit(1)
