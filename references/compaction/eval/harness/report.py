"""Summarize a run: pass rates per design and class, failure causes, token usage."""
import collections
import glob
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import jlines

out = sys.argv[1]
rows = jlines(os.path.join(out, "results.jsonl"))
arms = sorted({r["arm"] for r in rows}, key=lambda a: ["full", "lean", "levels", "pieoq"].index(a) if a in ["full", "lean", "levels", "pieoq"] else 9)
classes = sorted({r["cls"] for r in rows})

print("design   pass   " + "  ".join(f"{c:>5}" for c in classes) + "   present  causes of failure")
for arm in arms:
    rs = [r for r in rows if r["arm"] == arm]
    p = sum(r["pass"] for r in rs)
    per = []
    for c in classes:
        cs = [r for r in rs if r["cls"] == c]
        per.append(f"{sum(r['pass'] for r in cs)}/{len(cs)}")
    causes = collections.Counter(r.get("cause") or ("error" if r.get("error") else "?") for r in rs if not r["pass"])
    pres = sum(r["present"] for r in rs)
    print(f"{arm:<8} {p:>2}/{len(rs):<3} " + "  ".join(f"{x:>5}" for x in per) + f"   {pres:>2}/{len(rs):<4} " + ", ".join(f"{k} {v}" for k, v in causes.items()))

print("\nusage")
for arm in arms:
    rs = [r for r in rows if r["arm"] == arm]
    gin = sum((r.get("usage") or {}).get("input") or 0 for r in rs)
    gcr = sum((r.get("usage") or {}).get("cache_read") or 0 for r in rs)
    hin = sum((r.get("haiku_usage") or {}).get("input") or 0 for r in rs)
    w_in = w_cost = w_calls = 0
    vt = []
    for mp in glob.glob(os.path.join(out, "sessions", "*", f"view.{arm}.meta.json")):
        m = json.load(open(mp, encoding="utf-8"))
        vt.append(m["view_tokens"])
        for c in m["writer_calls"]:
            w_calls += 1
            w_in += ((c.get("usage") or {}).get("input") or 0)
            w_cost += c.get("cost") or 0
    print(f"{arm:<8} view ~{int(sum(vt) / max(1, len(vt))):,} tok | Gemini reader: {gin:,} fresh + {gcr:,} cached | "
          f"Haiku writer: {w_calls} calls, {w_in:,} tok, ${w_cost:.3f} | Haiku diagnosis: {hin:,} tok")

q = jlines(os.path.join(out, "quota.jsonl"))
if q:
    print(f"\nGemini quota: 5-hour {q[0]['five_hour_left']}% -> {q[-1]['five_hour_left']}% left; weekly {q[0]['weekly_left']}% -> {q[-1]['weekly_left']}% left")
