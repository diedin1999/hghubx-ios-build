#!/usr/bin/env python3
"""Post-process Android TV release APKs for Android 7.1 (API 25) / WebView 52.

1. Replaces Tauri's embedded `ipc-protocol.js` ES2018 object spread inside
   `libhghubx_lib.so` with an equal-length, semantically equivalent ES5
   `Object.assign(...)` expression so Chromium 52 WebView does not fail with a
   SyntaxError during IPC bootstrap.
2. Preserves every ZIP entry's original compression method (keeping
   `resources.arsc` stored uncompressed for Android 11+ compatibility) and
   strips any pre-existing JAR signature entries before downstream zipalign +
   apksigner.
3. Verifies that all `classes*.dex` files in each APK contain zero type
   references to `Ljava/lang/BootstrapMethodError;` (API 26+), ensuring the
   Jackson 2.13.5 Gradle pin took effect.
"""

from __future__ import annotations

import os
import re
import struct
import sys
import zipfile

OLD_IPC_SPREAD = (
    b"{\n"
    b"          ...options,\n"
    b"          customProtocolIpcBlocked: customProtocolIpcFailed\n"
    b"        }"
)
_NEW_IPC_BODY = (
    b"Object.assign({},options,{customProtocolIpcBlocked:customProtocolIpcFailed})"
)
NEW_IPC_SPREAD = _NEW_IPC_BODY + b" " * (len(OLD_IPC_SPREAD) - len(_NEW_IPC_BODY))
assert len(OLD_IPC_SPREAD) == len(NEW_IPC_SPREAD) == 93

FORBIDDEN_API26_TYPE = b"Ljava/lang/BootstrapMethodError;"
DEX_ENTRY_RE = re.compile(r"^classes\d*\.dex$")
JAR_SIG_RE = re.compile(r"^META-INF/(?:MANIFEST\.MF|[^/]+\.(?:SF|RSA|DSA|EC))$")


def _read_uleb128(data: bytes, offset: int) -> tuple[int, int]:
    value = 0
    shift = 0
    while True:
        byte = data[offset]
        offset += 1
        value |= (byte & 0x7F) << shift
        if (byte & 0x80) == 0:
            return value, offset
        shift += 7


def _dex_has_type(dex: bytes, target_descriptor: bytes) -> bool:
    if len(dex) < 112 or not dex.startswith(b"dex\n"):
        raise ValueError("invalid DEX header")
    str_count, str_off, type_count, type_off = struct.unpack_from("<IIII", dex, 56)
    for i in range(type_count):
        (str_idx,) = struct.unpack_from("<I", dex, type_off + i * 4)
        if str_idx >= str_count:
            raise ValueError(f"DEX type_id {i} string index out of range: {str_idx}")
        (str_data_off,) = struct.unpack_from("<I", dex, str_off + str_idx * 4)
        _, pos = _read_uleb128(dex, str_data_off)
        end = dex.index(b"\x00", pos)
        if dex[pos:end] == target_descriptor:
            return True
    return False


def process_apk(apk_path: str) -> None:
    if not os.path.isfile(apk_path):
        raise FileNotFoundError(f"APK not found: {apk_path}")

    tmp_path = f"{apk_path}.patched"
    so_patched = 0
    dex_checked = 0
    saw_resources_arsc = False

    try:
        with zipfile.ZipFile(apk_path, "r") as zin, zipfile.ZipFile(tmp_path, "w") as zout:
            for item in zin.infolist():
                name = item.filename
                if JAR_SIG_RE.match(name):
                    continue
                data = zin.read(name)

                if name == "resources.arsc":
                    saw_resources_arsc = True
                    if item.compress_type != zipfile.ZIP_STORED:
                        raise RuntimeError(
                            f"{apk_path}: resources.arsc must remain ZIP_STORED (got {item.compress_type})"
                        )

                if DEX_ENTRY_RE.match(name):
                    dex_checked += 1
                    if _dex_has_type(data, FORBIDDEN_API26_TYPE):
                        raise RuntimeError(
                            f"{apk_path}: {name} still references {FORBIDDEN_API26_TYPE.decode()} "
                            "(Android 7.1 / API 25 startup crash; check Jackson 2.13.5 pin)"
                        )

                if name.endswith("/libhghubx_lib.so") or name == "libhghubx_lib.so":
                    hits = data.count(OLD_IPC_SPREAD)
                    if hits:
                        data = data.replace(OLD_IPC_SPREAD, NEW_IPC_SPREAD)
                        so_patched += hits
                        print(f"[tv-apk] patched {name} ({hits} occurrence)")

                out_info = zipfile.ZipInfo(filename=name, date_time=item.date_time)
                out_info.compress_type = item.compress_type
                out_info.external_attr = item.external_attr
                out_info.create_system = item.create_system
                out_info.flag_bits = item.flag_bits & ~0x08
                zout.writestr(out_info, data, compress_type=item.compress_type)

        if dex_checked == 0:
            raise RuntimeError(f"{apk_path}: no classes*.dex found in APK")
        if not saw_resources_arsc:
            raise RuntimeError(f"{apk_path}: resources.arsc missing from APK")
        if so_patched == 0:
            raise RuntimeError(
                f"{apk_path}: expected Tauri IPC object-spread snippet not found in libhghubx_lib.so "
                "(Tauri upgraded? verify ipc-protocol.js before shipping)"
            )

        os.replace(tmp_path, apk_path)
        print(
            f"[tv-apk] ok {apk_path}: patched={so_patched}, "
            f"dex_checked={dex_checked}, resources.arsc=STORED, BootstrapMethodError=0"
        )
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("usage: patch-tv-apk.py <apk> [<apk> ...]", file=sys.stderr)
        return 2
    for apk in argv[1:]:
        process_apk(apk)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
