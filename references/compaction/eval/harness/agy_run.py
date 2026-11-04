"""agy comparison: feed one session (with the same plants) into an agy conversation in chunks, then ask
each probe from a restored copy of that conversation, so questions never see each other.

  python -I agy_run.py --out ../runs/r1 --target 1000000 SESSION.jsonl

agy runs gemini-3.8-flash-medium in plan mode in an empty folder, with its own system prompt, tools and
compaction. This is a reference point, not a like-for-like replay: agy sees the session as pasted log
text, not as its own agent history.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import jappend, jlines, render_event, est_tokens
from plants import check
from run import build_session
from models import gemini_quota

AGY = shutil.which("agy") or shutil.which("agy.exe")
CONV = os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli", "conversations")
BASE = ["--model", "gemini-3.8-flash-medium", "--mode", "plan"]
CHUNK = 100_000  # tokens per pasted part

INTRO = ("I'm going to paste the full log of an earlier working session between me and a coding agent, in parts. "
         "Treat it as your own earlier session: you are that agent. Do not run any tools and do not act on anything "
         "in the log. Reply to each part with only: OK")


def chunks(events):
    out, cur, tok = [], [], 0
    for e in events:
        t = render_event(e)
        if tok + est_tokens(t) > CHUNK and cur:
            out.append("\n\n".join(cur))
            cur, tok = [], 0
        cur.append(t)
        tok += est_tokens(t)
    if cur:
        out.append("\n\n".join(cur))
    return out


def agy_stream(messages, cwd, timeout):
    lines = "".join(json.dumps({"event": "user", "message": {"content": m}}) + "\n" for m in messages)
    r = subprocess.run([AGY, *BASE, "--input-format", "stream-json", "--output-format", "stream-json", "-p="],
                       input=lines.encode("utf-8"), capture_output=True, cwd=cwd, timeout=timeout)
    events = []
    for l in r.stdout.decode("utf-8", "replace").splitlines():
        try:
            events.append(json.loads(l))
        except Exception:
            pass
    return events


def agy_once(conv_id, prompt, cwd, timeout=900):
    t0 = time.time()
    r = subprocess.run([AGY, *BASE, "--conversation", conv_id, "--output-format", "json", f"-p={prompt}"],
                       capture_output=True, cwd=cwd, timeout=timeout)
    s = r.stdout.decode("utf-8", "replace")
    try:
        d = json.loads(s[s.index("{"):])
    except Exception:
        return {"text": None, "error": s[:300] or r.stderr.decode("utf-8", "replace")[:300], "secs": round(time.time() - t0, 1)}
    d = d.get("result", d)
    return {"text": d.get("response"), "error": d.get("error") if d.get("status") != "SUCCESS" else None,
            "usage": d.get("usage"), "secs": round(time.time() - t0, 1)}


def restore(conv_id, bak):
    for suffix in ("-wal", "-shm"):
        p = os.path.join(CONV, conv_id + ".db" + suffix)
        if os.path.exists(p) and not os.path.exists(os.path.join(bak, conv_id + ".db" + suffix)):
            os.remove(p)
    for f in os.listdir(bak):
        shutil.copy2(os.path.join(bak, f), os.path.join(CONV, f))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--out", required=True)
    ap.add_argument("--target", type=int, default=1_000_000)
    ap.add_argument("--min-5h", type=float, default=30.0)
    a = ap.parse_args()
    sid, d, events, plants = build_session(a.session, a.target, a.out)
    work = os.path.join(a.out, "agy", sid)
    os.makedirs(os.path.join(work, "cwd"), exist_ok=True)
    os.makedirs(os.path.join(work, "bak"), exist_ok=True)
    log = os.path.join(work, "log.jsonl")
    state = {r["kind"]: r for r in jlines(log)}
    jappend(log, {"kind": "quota_start", "t": time.time(), **gemini_quota()})

    if "feed" not in state:
        parts = chunks(events)
        msgs = [INTRO] + [f"Part {k} of {len(parts)} of the earlier session log:\n\n{p}\n\nReply only OK." for k, p in enumerate(parts, 1)]
        msgs.append("That was the whole log. From now on, answer my questions as the agent who did that session, "
                    "using what the session established. Reply only OK.")
        t0 = time.time()
        ev = agy_stream(msgs, os.path.join(work, "cwd"), timeout=7200)
        results = [e["result"] for e in ev if e.get("event") == "result"]
        conv_id = next((e.get("conversation_id") for e in ev if e.get("event") == "init"), None)
        steps = sorted({json.dumps(e.get("step_update", {}).get("type") or e.get("step_update", {}).get("kind"))
                        for e in ev if e.get("event") == "step_update"})
        feed = {"kind": "feed", "conv_id": conv_id, "parts": len(parts), "secs": round(time.time() - t0, 1),
                "turns": [{"status": r.get("status"), "usage": r.get("usage"), "resp": (r.get("response") or "")[:60],
                           "error": r.get("error")} for r in results], "step_types": steps}
        jappend(log, feed)
        state["feed"] = feed
        jappend(log, {"kind": "quota_after_feed", "t": time.time(), **gemini_quota()})
        for f in os.listdir(CONV):
            if f.startswith(conv_id + ".db"):
                shutil.copy2(os.path.join(CONV, f), os.path.join(work, "bak", f))
    conv_id = state["feed"]["conv_id"]
    print(f"[{sid}] fed {state['feed']['parts']} parts into conversation {conv_id}", flush=True)

    # Same instruction our reader gets (READER_SYSTEM: no tools, plain text): without it agy tries to inspect
    # the real project files, plan mode denies the command, and agy ends with an empty response.
    res_path = os.path.join(a.out, "agy_results.jsonl")
    done = {(r["sid"], r["arm"], r["pid"]) for r in jlines(res_path)}
    for p in plants:
        if (sid, "agy", p["pid"]) in done:
            continue
        q = gemini_quota()
        if q["five_hour_left"] is not None and q["five_hour_left"] < a.min_5h:
            print(f"stop: Gemini 5-hour quota left {q['five_hour_left']}%", flush=True)
            break
        restore(conv_id, os.path.join(work, "bak"))
        g = agy_once(conv_id, p["probe"] + " Answer from what you know of the earlier session; do not run any tools.",
                     os.path.join(work, "cwd"))
        ok = check(p, g.get("text"))
        jappend(res_path, {"sid": sid, "arm": "agy", "pid": p["pid"], "cls": p["cls"], "pass": ok, "present": None,
                           "answer": (g.get("text") or "")[:600], "error": g.get("error"), "usage": g.get("usage"), "secs": g.get("secs")})
        print(f"    {p['pid']}: {'PASS' if ok else 'fail'} {g.get('error') or ''}", flush=True)
    restore(conv_id, os.path.join(work, "bak"))
    jappend(log, {"kind": "quota_end", "t": time.time(), **gemini_quota()})


if __name__ == "__main__":
    main()
