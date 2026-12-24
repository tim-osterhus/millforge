"""Rebuild the released Python sidecar archives from this checkout.

The archives are unchanged since 0.2.2, so each result must match its
released SHA-256. A changed file needs a new archive name and admission.

Usage: python3 scripts/build_python_sidecars.py OUTPUT_DIR
"""

from __future__ import annotations

import gzip
import hashlib
import io
from pathlib import Path
import sys
import tarfile
import zlib

ROOT = Path(__file__).resolve().parent.parent
QUERY = ROOT / "optional/python-r1"
CONTEXT = ROOT / "optional/python-context"
SHARED = [
    "LICENSE.nano-rlm",
    "NOTICE.md",
    "nano_output.py",
    "profile.context.example.json",
    "profile.example.json",
    "python-dependencies.json",
]
ARCHIVES = {
    "millforge-python-context-0.2.2.tar.gz": (
        CONTEXT,
        [],
        "0953b2e2e553fa591e22e970a06cc7a2cfc0105cc476cf38bae464efcd2c417a",
    ),
    "millforge-python-r2-0.2.2.tar.gz": (
        QUERY,
        ["profile.query.example.json"],
        "7833b4f5308ebdfe30f234766a86c0bef05eaa9b589d751b4667776cee4e363a",
    ),
}


def archive(source: Path, extra: list[str]) -> bytes:
    files = {name: QUERY / name for name in [*SHARED, *extra]}
    files["LICENSE"] = ROOT / "LICENSE"
    for name in ["README.md", "bridge.py"]:
        files[name] = source / name
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as tar:
        top = tarfile.TarInfo("./")
        top.type, top.mode = tarfile.DIRTYPE, 0o755
        tar.addfile(top)
        for name in sorted(files):
            data = files[name].read_bytes()
            member = tarfile.TarInfo("./" + name)
            member.size, member.mode = len(data), 0o644
            tar.addfile(member, io.BytesIO(data))
    plain = raw.getvalue()
    pack = zlib.compressobj(9, zlib.DEFLATED, -15)
    # A fixed header keeps the gzip timestamp and file name out of the digest.
    header = bytes.fromhex("1f8b08000000000002ff")
    tail = zlib.crc32(plain).to_bytes(4, "little") + len(plain).to_bytes(4, "little")
    return header + pack.compress(plain) + pack.flush() + tail


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    output = Path(sys.argv[1])
    output.mkdir(parents=True, exist_ok=True)
    failed = False
    for name, (source, extra, expected) in ARCHIVES.items():
        data = archive(source, extra)
        with (output / name).open("xb") as file:
            file.write(data)
        digest = hashlib.sha256(data).hexdigest()
        # Another zlib build may compress differently, so name the tar digest too.
        plain = hashlib.sha256(gzip.decompress(data)).hexdigest()
        print(f"{digest}  {name}  tar {plain}")
        if digest != expected:
            print(f"{name}: expected {expected}", file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
