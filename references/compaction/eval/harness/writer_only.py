"""Writer-only check: rebuild one arm's view of an already-built session with another writer model and
report which planted values survive in the view. No reader calls; compares against the run's own
`present` flags for the same arm.

  python -I writer_only.py --run ../runs/wp1-b-s1 --sid 0a8a242d --arm levels --model opus --effort low
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import est_tokens, jdump, jlines
from models import claude
from run import ARMS
from policies import simulate


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--sid", required=True)
    ap.add_argument("--arm", default="levels")
    ap.add_argument("--model", required=True)
    ap.add_argument("--effort")
    a = ap.parse_args()
    d = os.path.join(a.run, "sessions", a.sid)
    events = json.load(open(os.path.join(d, "events.json"), encoding="utf-8"))
    plants = json.load(open(os.path.join(d, "plants.json"), encoding="utf-8"))
    tag = f"{a.arm}.{a.model}" + (f"-{a.effort}" if a.effort else "")
    pol = ARMS[a.arm](lambda s, p: claude(s, p, a.model, a.effort, timeout=1200))
    t0 = time.time()
    view, n_events, _ = simulate(events, pol)
    calls = getattr(pol, "calls", [])
    errs = [c["error"] for c in calls if c.get("error")]
    if errs:  # Levels falls back to a Lean record on writer failure, which would score as the writer keeping everything
        sys.exit(f"[{a.sid}] {len(errs)}/{len(calls)} writer calls failed, nothing saved: {errs[0][:200]}")
    meta = {"arm": a.arm, "model": a.model, "effort": a.effort, "events": n_events, "view_tokens": est_tokens(view),
            "build_secs": round(time.time() - t0, 1), "writer_calls": calls,
            "cost": round(sum(c.get("cost") or 0 for c in calls), 3),
            "decision_ops": sum(1 for e in pol.entries if e["kind"] == "decision"),
            "ledger_tokens": est_tokens(json.dumps(pol.entries))}
    open(os.path.join(d, f"view.{tag}.txt"), "w", encoding="utf-8").write(view)
    jdump(os.path.join(d, f"view.{tag}.meta.json"), meta)
    before = {r["pid"]: r.get("present") for r in jlines(os.path.join(a.run, "results.jsonl"))
              if r["sid"] == a.sid and r["arm"] == a.arm}
    print(f"[{a.sid}] {tag}: view ~{meta['view_tokens']:,} tokens, {n_events} events, "
          f"{meta['build_secs']}s, ${meta['cost']}, {meta['decision_ops']} decision entries")
    for p in plants:
        now = all(re.search(m, view, re.I) for m in p["must"])
        print(f"  {p['pid']}: {'kept' if now else 'DROPPED'}  (run's writer: {'kept' if before.get(p['pid']) else 'dropped'})")


if __name__ == "__main__":
    main()
