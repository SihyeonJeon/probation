#!/bin/bash
set -euo pipefail
assets=${QEMU_ASSETS:-/tmp/agent-stack-vm-$(id -u)}
guest_dir=$(cd -- "$(dirname -- "$0")" && pwd)
install -m 755 "$guest_dir/init" "$assets/guest/init"
install -m 644 "$guest_dir/probe.py" "$assets/guest/probe.py"
printf '127.0.0.1 localhost\n' > "$assets/guest/etc/hosts"
(cd "$assets/guest" && find . -print0 | cpio --null -o -H newc --owner=0:0) > "$assets/core.cpio.new"
mv "$assets/core.cpio.new" "$assets/core.cpio"
