"""Shared helpers: token estimate, secret scrubbing, event rendering, ingest shaping."""
import json
import re

CHARS_PER_TOKEN = 3.2


def est_tokens(s):
    return int(len(s) / CHARS_PER_TOKEN) + 1


SECRET_RES = [re.compile(p) for p in [
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
    r"sk-ant-[A-Za-z0-9_\-]{20,}",
    r"sk-[A-Za-z0-9_\-]{20,}",
    r"gh[pousr]_[A-Za-z0-9]{30,}",
    r"github_pat_[A-Za-z0-9_]{30,}",
    r"AIza[0-9A-Za-z_\-]{30,}",
    r"ya29\.[0-9A-Za-z_\-]{20,}",
    r"1//[0-9A-Za-z_\-]{30,}",
    r"xox[abprs]-[A-Za-z0-9\-]{10,}",
    r"AKIA[0-9A-Z]{16}",
    r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}",
    r"(?i)\b(password|passwd|secret|token|api[_-]?key|authorization|bearer)\b\s*[:=]\s*['\"]?[^\s'\",]{8,}",
    r"(?i)bearer\s+[A-Za-z0-9._\-]{16,}",
    r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}",
]]


def scrub(s):
    for r in SECRET_RES:
        s = r.sub("[REDACTED]", s)
    return s


ENVELOPE_LIMIT = 30_000  # chars; larger tool results enter as head + tail + envelope (DESIGN §5.2)


def shape_tool_result(text, log_id):
    if len(text) <= ENVELOPE_LIMIT:
        return text
    lines = text.count("\n") + 1
    return (text[:4000] + f"\n[truncated: {lines:,} lines, {len(text):,} chars, kept head 4k / tail 2k; "
            f"open(\"log:{log_id}\") for all]\n" + text[-2000:])


def render_event(e):
    k = e["kind"]
    if k == "user":
        return f"[log:{e['id']}] USER: {e['text']}"
    if k == "assistant":
        return f"[log:{e['id']}] ASSISTANT: {e['text']}"
    if k == "tool_call":
        return f"[log:{e['id']}] TOOL CALL {e.get('tool', '')}: {e['text']}"
    if k == "tool_result":
        return f"[log:{e['id']}] TOOL RESULT: {e['text']}"
    return f"[log:{e['id']}] {k.upper()}: {e['text']}"


def render_events(events):
    return "\n\n".join(render_event(e) for e in events)


def tokens_of(events):
    return sum(est_tokens(render_event(e)) for e in events)


def head_tail(s, max_chars):
    if len(s) <= max_chars:
        return s
    h = max_chars * 2 // 3
    return s[:h] + " … " + s[-(max_chars - h):]


def jdump(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)


def jappend(path, obj):
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")


def jlines(path):
    try:
        with open(path, encoding="utf-8") as f:
            return [json.loads(l) for l in f if l.strip()]
    except FileNotFoundError:
        return []
