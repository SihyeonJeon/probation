#!/bin/sh
set -eu

case "$1" in
  npm)
    archive="$PWD/node.tar.xz"
    curl -fsS --connect-timeout 10 --max-time 32 https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz -o "$archive"
    printf '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb  %s\n' "$archive" | sha256sum -c
    mkdir -p "$PWD/runtime"
    tar -xJf "$archive" -C "$PWD/runtime" --strip-components=1
    rm "$archive"
    ;;
  pypi)
    archive="$PWD/uv.whl"
    curl -fsS --connect-timeout 10 --max-time 32 https://files.pythonhosted.org/packages/46/69/144f6db851d49aa6f25b040dc5c8c684b8f92df9e8d452c7abc619c6ec23/uv-0.10.2-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl -o "$archive"
    printf '937687df0380d636ceafcb728cf6357f0432588e721892128985417b283c3b54  %s\n' "$archive" | sha256sum -c
    mkdir -p "$PWD/runtime/bin"
    python3 - "$archive" <<'PY'
import pathlib
import shutil
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as wheel:
    for name in ("uv", "uvx"):
        member = next(path for path in wheel.namelist() if path.endswith("/scripts/" + name))
        path = pathlib.Path("runtime/bin") / name
        with wheel.open(member) as source, path.open("wb") as destination:
            shutil.copyfileobj(source, destination)
        path.chmod(0o755)
PY
    rm "$archive"
    ;;
esac
