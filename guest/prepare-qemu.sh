#!/bin/bash
set -euo pipefail
vm_dir=${QEMU_ASSETS:-/tmp/agent-stack-vm-$(id -u)}
mkdir -p "$vm_dir"
cd "$vm_dir"
apt download qemu-system-x86 qemu-system-common qemu-system-data seabios \
    libfdt1 libpmem1 librdmacm1t64 libslirp0 libibverbs1 libndctl6 libdaxctl1
for package in ./*.deb; do dpkg-deb -x "$package" root; done
export LD_LIBRARY_PATH="$PWD/root/usr/lib/x86_64-linux-gnu"
root/usr/bin/qemu-system-x86_64 --version
base=https://dl-cdn.alpinelinux.org/alpine/v3.23
curl -fsSL "$base/releases/x86_64/alpine-virt-3.23.0-x86_64.iso" -o alpine.iso
curl -fsSL "$base/releases/x86_64/alpine-minirootfs-3.23.0-x86_64.tar.gz" -o miniroot.tar.gz
UV_CACHE_DIR="$PWD/uv" uv run --no-project --with pycdlib python - <<'PY'
import pycdlib
image = pycdlib.PyCdlib()
image.open("alpine.iso")
image.get_file_from_iso("kernel", rr_path="/boot/vmlinuz-virt")
image.get_file_from_iso("base-init.gz", rr_path="/boot/initramfs-virt")
image.close()
PY
curl -fsSL "$base/main/x86_64/apk-tools-static-3.0.12-r0.apk" -o apk-tools.apk
mkdir -p apktools guest modules
tar -xf apk-tools.apk -C apktools sbin/apk.static
tar -xzf miniroot.tar.gz -C guest --no-same-owner
printf '%s\n' "$base/main" "$base/community" > guest/etc/apk/repositories
apktools/sbin/apk.static --root "$PWD/guest" --no-scripts --no-cache add nodejs npm python3 uv ca-certificates
(cd modules && zcat ../base-init.gz | cpio -id 'usr/lib/modules/*' 2>/dev/null)
cp -a modules/usr/lib/modules guest/usr/lib/
