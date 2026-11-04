"""Model callers: Haiku via `claude -p` (writer, diagnostic reader), Gemini 3.8 Flash via Pi RPC (reader)."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import time

from pirpc import Pi

CLAUDE = shutil.which("claude") or shutil.which("claude.cmd")
# Writers run from an empty folder: from the harness folder, Claude Code's project context reached Haiku and it
# sometimes refused the span as "not this project" (2026-10-31).
WRITER_CWD = os.path.join(tempfile.gettempdir(), "compaction-writer-cwd")
os.makedirs(WRITER_CWD, exist_ok=True)


def haiku(system, prompt, timeout=400):
    return claude(system, prompt, "haiku", timeout=timeout)


def claude(system, prompt, model, effort=None, timeout=400):
    env = dict(os.environ, DISABLE_PROMPT_CACHING="1")
    t0 = time.time()
    try:
        r = subprocess.run([CLAUDE, "-p", "--model", model, *(["--effort", effort] if effort else []),
                            "--system-prompt", system, "--tools", "",
                            "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"],
                           input=prompt.encode("utf-8"), capture_output=True, env=env, timeout=timeout, cwd=WRITER_CWD)
        d = json.loads(r.stdout.decode("utf-8", "replace"))
    except Exception as ex:  # timeout, bad JSON
        return {"text": None, "error": repr(ex)[:300], "secs": round(time.time() - t0, 1)}
    u = d.get("usage") or {}
    return {"text": d.get("result"), "error": d.get("result") if d.get("is_error") else None,
            "usage": {"input": u.get("input_tokens"), "output": u.get("output_tokens"),
                      "cache_read": u.get("cache_read_input_tokens"), "cache_write": u.get("cache_creation_input_tokens")},
            "cost": d.get("total_cost_usd"), "secs": round(time.time() - t0, 1), "models": d.get("modelUsage")}


GEMINI_ARGS = ["--no-session", "--model", "antigravity/gemini-3.8-flash", "--thinking", "medium",
               "--no-tools", "--no-skills", "--no-context-files"]


def _walk(x, fn):
    if isinstance(x, dict):
        fn(x)
        for v in x.values():
            _walk(v, fn)
    elif isinstance(x, list):
        for v in x:
            _walk(v, fn)


def gemini(system, prompt, timeout=300, retries=2):
    """One reader call; retries when Gemini ends with MALFORMED_FUNCTION_CALL or no text (it sometimes
    tries to call a tool even though none is declared)."""
    for attempt in range(retries + 1):
        r = _gemini_once(system, prompt, timeout)
        if r.get("text") and not r.get("error"):
            break
    r["attempts"] = attempt + 1
    return r


def _gemini_once(system, prompt, timeout):
    os.environ["ANTIGRAVITY_NO_EXTRA_TOOLS"] = "1"
    t0 = time.time()
    pi = Pi(GEMINI_ARGS + ["--system-prompt", system])
    pi.collect(timeout=20, quiet=4)
    pi.send({"type": "prompt", "message": prompt})
    ev = pi.collect(until=lambda e: e.get("type") == "agent_end", timeout=timeout)
    pi.close()
    texts, usages, errors = [], [], []
    for e in ev:
        if e.get("type") != "message_end":
            continue
        m = e.get("message") or {}
        if m.get("role") == "assistant":
            for p in m.get("content") or []:
                if isinstance(p, dict) and p.get("type") == "text":
                    texts.append(p.get("text", ""))
            if isinstance(m.get("usage"), dict):
                usages.append(m["usage"])
            if m.get("errorMessage") or m.get("stopReason") == "error":
                errors.append(str(m.get("errorMessage"))[:300])
    u = usages[-1] if usages else {}
    return {"text": "\n".join(texts) if texts else None, "error": "; ".join(errors) or (None if texts else "no text"),
            "usage": {"input": u.get("input"), "cache_read": u.get("cacheRead"), "output": u.get("output"),
                      "reasoning": u.get("reasoning")}, "secs": round(time.time() - t0, 1)}


def gemini_quota():
    pi = Pi(["--no-session", "--model", "antigravity/gemini-3.8-flash"])
    pi.collect(timeout=20, quiet=4)
    pi.send({"type": "prompt", "message": "/antigravity.usage"})
    ev = pi.collect(timeout=90, quiet=10)
    pi.close()
    txt = "\n".join(e.get("message", "") for e in ev if e.get("method") == "notify")
    gem = txt.split("Claude and GPT")[0]
    wk = re.search(r"Weekly Limit Remaining: ([\d.]+)%", gem)
    fh = re.search(r"Five Hour Limit Remaining: ([\d.]+)%", gem)
    return {"weekly_left": float(wk.group(1)) if wk else None, "five_hour_left": float(fh.group(1)) if fh else None}
