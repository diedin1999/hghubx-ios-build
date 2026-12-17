#!/usr/bin/env python3
"""Format and publish HGhubX GitHub Releases cleanly to a Telegram group.

Design goals:
- Rich, readable Telegram HTML formatting (blockquote intro, expandable install
  tips, emoji section headings, clean spacing, inline GitHub Release button).
- Deterministic platform-based asset grouping (Mobile / Desktop / Android TV),
  filtering out internal updater artifacts (*.sig, latest.json, *.app.tar.gz).
- Dual batching guard (<= 10 files AND <= 38 MiB cumulative payload per
  sendMediaGroup request) so multi-platform uploads never hit Telegram's 50 MB
  multipart limit; single-file batches automatically use sendDocument.
- Places document-album captions on the LAST item so Telegram renders the group
  footer cleanly, retries on 429 retry_after, redacts bot tokens from errors,
  and exits non-zero on any delivery failure.
"""

from __future__ import annotations

import argparse
import glob
import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

MAX_SINGLE_FILE_BYTES = 49 * 1024 * 1024
MAX_BATCH_BYTES = 38 * 1024 * 1024
MAX_BATCH_ITEMS = 10
MAX_MESSAGE_CHARS = 3900
MAX_CAPTION_CHARS = 1000
PACE_DELAY_SECONDS = 1.5

SKIP_EXACT_NAMES = {
    "latest.json",
    "desktop-updater-verification.json",
}
SKIP_SUFFIXES = (
    ".sig",
    ".app.tar.gz",
    ".nsis.zip",
    ".blockmap",
)

SECTION_ICONS = {
    "新增与优化": "✨",
    "修复": "🛠",
    "安装与兼容提示": "📦",
    "致谢": "🙏",
}

PR_REF_RE = re.compile(r"[（(]\s*#\d+(?:[、,，\s–—-]+\s*#?\d+)*\s*[）)]")


def redact_secret(text: str, secret: str) -> str:
    if not secret:
        return text
    return text.replace(secret, "[REDACTED]")


def format_mib(size_bytes: int) -> str:
    if size_bytes >= 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.2f} MiB"
    if size_bytes >= 1024:
        return f"{size_bytes / 1024:.1f} KiB"
    return f"{size_bytes} B"


def inline_md_to_html(raw: str) -> str:
    """Convert inline Markdown (`code`, [label](url), **bold**) to safe Telegram HTML."""
    tokens: list[str] = []

    def stash(rendered: str) -> str:
        idx = len(tokens)
        tokens.append(rendered)
        return f"\x00TGTOK{idx}\x00"

    # 1. Protect inline code spans first so *, [, ] inside code are never touched.
    def repl_code(m: re.Match[str]) -> str:
        inner = html.escape(m.group(1), quote=False)
        return stash(f"<code>{inner}</code>")

    s = re.sub(r"`([^`]+)`", repl_code, raw)

    # 2. Protect Markdown links [label](https://...).
    def repl_link(m: re.Match[str]) -> str:
        label = html.escape(m.group(1), quote=False)
        href = html.escape(m.group(2), quote=True)
        return stash(f'<a href="{href}">{label}</a>')

    s = re.sub(r"\[([^\]]+)\]\((https?://[^)\s]+)\)", repl_link, s)

    # 3. Escape all remaining raw HTML entities, then convert **bold**.
    s = html.escape(s, quote=False)
    s = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", s)

    # 4. Restore stashed HTML tokens.
    for idx, tok in enumerate(tokens):
        s = s.replace(f"\x00TGTOK{idx}\x00", tok)
    return s


def strip_pr_refs(text: str) -> str:
    cleaned = PR_REF_RE.sub("", text)
    return re.sub(r"\s{2,}", " ", cleaned).strip()


def format_release_blocks(tag: str, name: str, body: str) -> list[str]:
    """Build structured Telegram HTML section blocks from release notes Markdown."""
    text = body.replace("\r\n", "\n").strip()
    # Drop the CI verification section (kept on GitHub Release, noise in group chat).
    ver_match = re.search(r"^##\s+验证\s*$", text, re.M)
    if ver_match:
        text = text[: ver_match.start()].rstrip()
    # Drop leading H1 heading (we render our own formatted header).
    text = re.sub(r"^#\s+.*\n+", "", text, count=1).strip()

    is_tv = tag.startswith("tv-v")
    display_name = name.strip() or tag
    if is_tv:
        title = display_name if display_name.startswith("HGhubX") else f"HGhubX TV {display_name}"
        header = f"📺 <b>{html.escape(title, quote=False)} 正式发布</b>"
    else:
        title = display_name if display_name.startswith("HGhubX") else f"HGhubX {display_name}"
        header = f"🚀 <b>{html.escape(title, quote=False)} 正式发布</b>"

    # Split document into intro + named `## ` sections.
    sections: list[tuple[str | None, list[str]]] = []
    cur_heading: str | None = None
    cur_lines: list[str] = []
    for line in text.split("\n"):
        if line.startswith("## "):
            sections.append((cur_heading, cur_lines))
            cur_heading = line[3:].strip()
            cur_lines = []
        else:
            cur_lines.append(line)
    sections.append((cur_heading, cur_lines))

    blocks: list[str] = [header]
    for heading, lines in sections:
        cleaned = [ln.strip() for ln in lines if ln.strip()]
        if not cleaned:
            continue

        if heading is None:
            intro = "\n".join(inline_md_to_html(ln) for ln in cleaned)
            blocks.append(f"<blockquote>{intro}</blockquote>")
            continue

        icon = SECTION_ICONS.get(heading, "📌")
        sec_header = f"{icon} <b>{html.escape(heading, quote=False)}</b>"

        if heading == "安装与兼容提示":
            bullet_lines = []
            for ln in cleaned:
                item = ln[2:].strip() if ln.startswith("- ") else ln
                bullet_lines.append(f"• {inline_md_to_html(item)}")
            blocks.append(f"{sec_header}\n<blockquote expandable>" + "\n".join(bullet_lines) + "</blockquote>")
            continue

        rendered_items: list[str] = []
        for ln in cleaned:
            num_match = re.match(r"^(\d+)\.\s+\*\*(.+?)\*\*[：:]\s*(.+)$", ln)
            if num_match:
                num, item_title, item_desc = num_match.groups()
                clean_title = strip_pr_refs(item_title)
                rendered_items.append(
                    f"<b>{num}. {inline_md_to_html(clean_title)}</b>\n{inline_md_to_html(item_desc)}"
                )
            elif ln.startswith("- "):
                rendered_items.append(f"• {inline_md_to_html(ln[2:].strip())}")
            else:
                rendered_items.append(inline_md_to_html(ln))

        joiner = "\n\n" if any("\n" in item for item in rendered_items) else "\n"
        blocks.append(f"{sec_header}\n{joiner.join(rendered_items)}")

    return blocks


def pack_text_messages(blocks: list[str], limit: int = MAX_MESSAGE_CHARS) -> list[str]:
    """Pack HTML blocks into one or more Telegram messages without splitting tags."""
    messages: list[str] = []
    current = ""
    for block in blocks:
        candidate = f"{current}\n\n{block}" if current else block
        if len(candidate) <= limit:
            current = candidate
        else:
            if current:
                messages.append(current)
            if len(block) <= limit:
                current = block
            else:
                # Fallback split by blank-line sub-items if one section alone exceeds limit.
                sub_parts = block.split("\n\n")
                sub_cur = ""
                for sub in sub_parts:
                    sub_cand = f"{sub_cur}\n\n{sub}" if sub_cur else sub
                    if len(sub_cand) <= limit:
                        sub_cur = sub_cand
                    else:
                        if sub_cur:
                            messages.append(sub_cur)
                        sub_cur = sub[:limit]
                current = sub_cur
    if current:
        messages.append(current)
    return messages


def is_ignored_asset(filename: str) -> bool:
    if filename in SKIP_EXACT_NAMES:
        return True
    return any(filename.endswith(sfx) for sfx in SKIP_SUFFIXES)


def describe_asset(filename: str) -> tuple[str, int, str]:
    """Return (group_id, sort_rank, short_label) for a release asset."""
    low = filename.lower()
    if filename == "SHA256SUMS.txt":
        return ("checksum", 99, "SHA-256 校验清单")

    if low.startswith("hghubx-tv_"):
        if "_arm64.apk" in low:
            return ("tv", 10, "Android TV arm64（主流盒子首选）")
        if "_arm.apk" in low:
            return ("tv", 20, "Android TV armv7（32 位老盒子）")
        if "_x86_64.apk" in low:
            return ("tv", 30, "Android TV x86_64")
        return ("tv", 50, "Android TV 安装包")

    if low.endswith(".apk"):
        if "_arm64.apk" in low:
            return ("mobile", 10, "Android arm64（主流手机首选）")
        if "_arm.apk" in low:
            return ("mobile", 20, "Android armv7（32 位旧设备）")
        if "_x86_64.apk" in low:
            return ("mobile", 30, "Android x86_64")
        return ("mobile", 35, "Android 安装包")
    if low.endswith(".ipa"):
        return ("mobile", 40, "iOS 未签名包（需自签）")
    if low.endswith(".hap"):
        return ("mobile", 50, "HarmonyOS 未签名包（需自签）")

    if low.endswith("-setup.exe") or low.endswith(".exe"):
        return ("desktop", 10, "Windows 安装版（x64）")
    if low.endswith("_portable.zip"):
        return ("desktop", 20, "Windows 便携版（x64）")
    if low.endswith(".dmg"):
        label = "macOS 通用版（Apple Silicon / Intel）" if "universal" in low else "macOS 安装包"
        return ("desktop", 30, label)
    if low.endswith(".deb"):
        return ("desktop", 40, "Linux DEB（Debian / Ubuntu）")
    if low.endswith(".rpm"):
        return ("desktop", 50, "Linux RPM（Fedora / openSUSE）")

    return ("other", 80, filename)


def plan_asset_batches(tag: str, assets_dir: str) -> tuple[list[dict[str, Any]], list[str]]:
    """Filter, group, sort, and size-pack release assets into Telegram upload batches."""
    skipped: list[str] = []
    raw_paths = sorted(p for p in glob.glob(os.path.join(assets_dir, "*")) if os.path.isfile(p))

    grouped: dict[str, list[tuple[int, str, str, int]]] = {
        "tv": [],
        "mobile": [],
        "desktop": [],
        "other": [],
    }
    checksum_entry: tuple[int, str, str, int] | None = None

    for path in raw_paths:
        fname = os.path.basename(path)
        size = os.path.getsize(path)
        if is_ignored_asset(fname):
            skipped.append(f"{fname}（更新器内部文件，已跳过）")
            continue
        if size > MAX_SINGLE_FILE_BYTES:
            skipped.append(f"{fname}（{format_mib(size)} 超过 Telegram 50 MB 单文件上限，已跳过）")
            continue
        grp, rank, label = describe_asset(fname)
        if grp == "checksum":
            checksum_entry = (rank, path, label, size)
        else:
            grouped[grp].append((rank, path, label, size))

    is_tv = tag.startswith("tv-v")
    group_specs = (
        [("tv", f"📺 <b>HGhubX TV {html.escape(tag, quote=False)} · Android TV 安装包</b>")]
        if is_tv
        else [
            ("mobile", f"📱 <b>HGhubX {html.escape(tag, quote=False)} · 移动端安装包</b>"),
            ("desktop", f"💻 <b>HGhubX {html.escape(tag, quote=False)} · 桌面端安装包</b>"),
            ("other", f"📎 <b>HGhubX {html.escape(tag, quote=False)} · 其他附件</b>"),
        ]
    )

    # Attach SHA256SUMS.txt to the last non-empty group so it never becomes a lonely 1-file album.
    active_groups = [(gid, title) for gid, title in group_specs if grouped[gid]]
    if checksum_entry is not None:
        if active_groups:
            grouped[active_groups[-1][0]].append(checksum_entry)
        else:
            grouped["other"].append(checksum_entry)
            active_groups.append(("other", f"📎 <b>HGhubX {html.escape(tag, quote=False)} · 校验清单</b>"))

    batches: list[dict[str, Any]] = []
    for gid, title in active_groups:
        items = sorted(grouped[gid], key=lambda item: (item[0], os.path.basename(item[1])))
        sub_batches: list[list[tuple[int, str, str, int]]] = []
        cur: list[tuple[int, str, str, int]] = []
        cur_bytes = 0
        for item in items:
            _, _, _, size = item
            if cur and (len(cur) >= MAX_BATCH_ITEMS or cur_bytes + size > MAX_BATCH_BYTES):
                sub_batches.append(cur)
                cur = []
                cur_bytes = 0
            cur.append(item)
            cur_bytes += size
        if cur:
            sub_batches.append(cur)

        total_parts = len(sub_batches)
        for part_idx, sub in enumerate(sub_batches, start=1):
            heading = f"{title}（{part_idx}/{total_parts}）" if total_parts > 1 else title
            lines = [heading]
            for _, p, label, sz in sub:
                fname = os.path.basename(p)
                lines.append(f"• <code>{html.escape(fname, quote=False)}</code> — {html.escape(label, quote=False)}（{format_mib(sz)}）")
            caption = "\n".join(lines)
            if len(caption) > MAX_CAPTION_CHARS:
                caption = "\n".join(lines[:1] + [f"• <code>{html.escape(os.path.basename(p), quote=False)}</code>（{format_mib(sz)}）" for _, p, _, sz in sub])
                caption = caption[:MAX_CAPTION_CHARS]
            batches.append(
                {
                    "group": gid,
                    "title": heading,
                    "files": [p for _, p, _, _ in sub],
                    "totalBytes": sum(sz for _, _, _, sz in sub),
                    "caption": caption,
                }
            )

    return batches, skipped


def tg_post_json(token: str, method: str, payload: dict[str, Any]) -> dict[str, Any]:
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    for attempt in range(3):
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json; charset=utf-8"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                parsed = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raw_err = err.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_err)
            except Exception:
                raise RuntimeError(
                    f"Telegram {method} HTTP {err.code}: {redact_secret(raw_err[:300], token)}"
                ) from None
        except Exception as err:
            raise RuntimeError(
                f"Telegram {method} request error: {redact_secret(str(err), token)}"
            ) from None

        if parsed.get("ok"):
            return parsed
        retry_after = (parsed.get("parameters") or {}).get("retry_after")
        if parsed.get("error_code") == 429 and isinstance(retry_after, (int, float)) and attempt < 2:
            wait_s = int(retry_after) + 1
            print(f"Telegram {method} rate-limited, sleeping {wait_s}s...", flush=True)
            time.sleep(wait_s)
            continue
        desc = redact_secret(str(parsed.get("description") or parsed), token)
        raise RuntimeError(f"Telegram {method} failed (code={parsed.get('error_code')}): {desc}")
    raise RuntimeError(f"Telegram {method} failed after retries")


def tg_upload_batch(token: str, chat_id: str, batch: dict[str, Any]) -> dict[str, Any]:
    files: list[str] = batch["files"]
    caption: str = batch["caption"]
    if len(files) == 1:
        method = "sendDocument"
        url = f"https://api.telegram.org/bot{token}/{method}"
        curl_args = [
            "curl",
            "-sS",
            "--max-time",
            "600",
            "-X",
            "POST",
            url,
            "-F",
            f"chat_id={chat_id}",
            "-F",
            f"document=@{files[0]}",
            "-F",
            f"caption={caption}",
            "-F",
            "parse_mode=HTML",
        ]
    else:
        method = "sendMediaGroup"
        url = f"https://api.telegram.org/bot{token}/{method}"
        media = []
        last_idx = len(files) - 1
        for i in range(len(files)):
            entry: dict[str, Any] = {"type": "document", "media": f"attach://f{i}"}
            # Telegram displays document-album footer caption from the LAST item.
            if i == last_idx:
                entry["caption"] = caption
                entry["parse_mode"] = "HTML"
            media.append(entry)
        curl_args = [
            "curl",
            "-sS",
            "--max-time",
            "600",
            "-X",
            "POST",
            url,
            "-F",
            f"chat_id={chat_id}",
            "-F",
            f"media={json.dumps(media, ensure_ascii=False)}",
        ]
        for i, path in enumerate(files):
            curl_args += ["-F", f"f{i}=@{path}"]

    for attempt in range(3):
        res = subprocess.run(curl_args, capture_output=True, text=True, timeout=660)
        if res.returncode != 0:
            stderr = redact_secret((res.stderr or "").strip()[:300], token)
            raise RuntimeError(f"Telegram {method} curl exit {res.returncode}: {stderr}")
        try:
            parsed = json.loads(res.stdout)
        except Exception:
            out = redact_secret((res.stdout or "").strip()[:300], token)
            raise RuntimeError(f"Telegram {method} non-JSON response: {out}") from None
        if parsed.get("ok"):
            return parsed
        retry_after = (parsed.get("parameters") or {}).get("retry_after")
        if parsed.get("error_code") == 429 and isinstance(retry_after, (int, float)) and attempt < 2:
            wait_s = int(retry_after) + 1
            print(f"Telegram {method} rate-limited, sleeping {wait_s}s...", flush=True)
            time.sleep(wait_s)
            continue
        desc = redact_secret(str(parsed.get("description") or parsed), token)
        raise RuntimeError(f"Telegram {method} failed (code={parsed.get('error_code')}): {desc}")
    raise RuntimeError(f"Telegram {method} failed after retries")


def load_release_from_gh(repo: str, tag: str) -> tuple[str, str, str]:
    res = subprocess.run(
        ["gh", "release", "view", tag, "--repo", repo, "--json", "name,body,url"],
        capture_output=True,
        text=True,
        check=True,
    )
    rel = json.loads(res.stdout)
    return (rel.get("name") or tag, rel.get("body") or "", rel.get("url") or "")


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish GitHub Release announcement & assets to Telegram.")
    parser.add_argument("--tag", required=True, help="Release tag (e.g. v3.5.0 or tv-v3.5.0)")
    parser.add_argument("--repo", default=os.environ.get("REPO", "zxsos/HGhubX"))
    parser.add_argument("--assets-dir", default="assets")
    parser.add_argument("--body-file", default="", help="Optional local Markdown file (for dry-run)")
    parser.add_argument("--name", default="", help="Optional release title override (for dry-run)")
    parser.add_argument("--url", default="", help="Optional release URL override (for dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Print formatted HTML & upload plan without calling Telegram")
    args = parser.parse_args()

    if args.body_file:
        body = Path(args.body_file).read_text(encoding="utf-8")
        name = args.name or (f"HGhubX TV {args.tag}" if args.tag.startswith("tv-v") else args.tag)
        url = args.url or f"https://github.com/{args.repo}/releases/tag/{args.tag}"
    else:
        name, body, url = load_release_from_gh(args.repo, args.tag)

    blocks = format_release_blocks(args.tag, name, body)
    messages = pack_text_messages(blocks)
    batches, skipped = plan_asset_batches(args.tag, args.assets_dir)

    if args.dry_run:
        print(f"=== DRY RUN: {args.tag} ({len(messages)} text msg, {len(batches)} upload batch(es)) ===")
        for idx, msg in enumerate(messages, start=1):
            print(f"\n--- TEXT MESSAGE {idx}/{len(messages)} ({len(msg)} chars) ---")
            print(msg)
        if url:
            print(f"\n--- INLINE BUTTON ---\n[查看完整发布说明 (GitHub)] -> {url}")
        if skipped:
            print("\n--- SKIPPED ASSETS ---")
            for s in skipped:
                print(f"  - {s}")
        for idx, batch in enumerate(batches, start=1):
            api_method = "sendDocument" if len(batch["files"]) == 1 else "sendMediaGroup"
            print(
                f"\n--- UPLOAD BATCH {idx}/{len(batches)}: {api_method} "
                f"({len(batch['files'])} files, {format_mib(batch['totalBytes'])}) ---"
            )
            for f in batch["files"]:
                print(f"  * {os.path.basename(f)} ({format_mib(os.path.getsize(f))})")
            print(f"  CAPTION ({len(batch['caption'])} chars, on last item):")
            print(batch["caption"])
        return 0

    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        print("Error: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set", file=sys.stderr)
        return 1

    for s in skipped:
        print(f"skipped: {s}", flush=True)

    for idx, msg in enumerate(messages):
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "text": msg,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if idx == len(messages) - 1 and url:
            payload["reply_markup"] = {
                "inline_keyboard": [[{"text": "查看完整发布说明 (GitHub)", "url": url}]]
            }
        sent = tg_post_json(token, "sendMessage", payload)
        msg_id = (sent.get("result") or {}).get("message_id")
        print(f"message {idx + 1}/{len(messages)} sent: ok={sent.get('ok')} id={msg_id}", flush=True)
        time.sleep(PACE_DELAY_SECONDS)

    for idx, batch in enumerate(batches, start=1):
        res = tg_upload_batch(token, chat_id, batch)
        result = res.get("result")
        count = len(result) if isinstance(result, list) else 1
        print(
            f"batch {idx}/{len(batches)} ({batch['group']}) sent: ok={res.get('ok')} "
            f"items={count} size={format_mib(batch['totalBytes'])}",
            flush=True,
        )
        if idx < len(batches):
            time.sleep(PACE_DELAY_SECONDS)

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
