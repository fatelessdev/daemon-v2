"""Eval driver: sessions x designs x planted probes, resumable, quota-guarded.

  python -I run.py --out ../runs/pilot --target 200000 SESSION.jsonl [SESSION.jsonl ...]

Per failed probe it diagnoses the cause (DESIGN §12, user's rule 2026-10-29):
  dropped  - the planted value is not in the view: lost by the writer (levels, pieoq) or the design (lean)
  reader   - the value is in the view; Haiku answers correctly from the same view -> Gemini's ability
  layout   - the value is in the view; Haiku also fails -> the design presents it badly
"""
import argparse
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import jappend, jdump, jlines, render_events, tokens_of, est_tokens
from loader import load_any, prefix, renumber
from plants import make_plants, make_plants_v2, insert_plants, check
from policies import Full, Lean, Levels, LevelsOld, PiEOQ, simulate, READER_SYSTEM
from models import haiku, gemini, gemini_quota

ARMS = {"full": Full, "lean": Lean, "levels": Levels, "levels_old": LevelsOld, "pieoq": PiEOQ}


def build_session(path, target, out, plants_v=1):
    import json
    base = os.path.splitext(os.path.basename(path))[0]
    sid = base.rsplit("-", 5)[-5][:8] if base.startswith("rollout-") else base[:8]  # Codex: thread uuid (last one for forks)
    d = os.path.join(out, "sessions", sid)
    os.makedirs(d, exist_ok=True)
    ev_path, pl_path = os.path.join(d, "events.json"), os.path.join(d, "plants.json")
    if plants_v == 1:
        plants = make_plants(sid)
    elif os.path.exists(pl_path):
        plants = json.load(open(pl_path, encoding="utf-8"))
    if os.path.exists(ev_path):
        return sid, d, json.load(open(ev_path, encoding="utf-8")), plants
    events = prefix(load_any(path), target)
    if plants_v in (2, 3):
        plants = make_plants_v2(sid, events, heldout=plants_v == 3)
        jdump(pl_path, plants)
    events = renumber(insert_plants(events, plants, seed=sid))
    jdump(ev_path, events)
    return sid, d, events, plants


def build_view(arm, events, d):
    import json
    vp, mp = os.path.join(d, f"view.{arm}.txt"), os.path.join(d, f"view.{arm}.meta.json")
    if os.path.exists(vp):
        return open(vp, encoding="utf-8").read(), json.load(open(mp, encoding="utf-8"))
    pol = ARMS[arm](haiku)
    t0 = time.time()
    view, n_events, win_start = simulate(events, pol)
    meta = {"arm": arm, "events": n_events, "window_start": win_start, "view_tokens": est_tokens(view),
            "build_secs": round(time.time() - t0, 1), "writer_calls": getattr(pol, "calls", []),
            "gate_bad_strings": [r.get("gate_bad_strings") for r in getattr(pol, "records", []) if r.get("gate_bad_strings")]}
    open(vp, "w", encoding="utf-8").write(view)
    jdump(mp, meta)
    return view, meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("sessions", nargs="+")
    ap.add_argument("--out", required=True)
    ap.add_argument("--target", type=int, default=200_000)
    ap.add_argument("--arms", default="full,lean,levels,pieoq")
    ap.add_argument("--plants", type=int, default=1, help="1 = fixed plants, 2 = project-fitting plants (plants.make_plants_v2), 3 = 2 plus the held-out U3c decision")
    ap.add_argument("--min-5h", type=float, default=25.0, help="stop when Gemini 5-hour quota left falls below this")
    ap.add_argument("--probe-par", type=int, default=1, help="Gemini probes run at once per session")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    res_path = os.path.join(a.out, "results.jsonl")
    done = {(r["sid"], r["arm"], r["pid"]) for r in jlines(res_path)}
    jappend(os.path.join(a.out, "quota.jsonl"), {"t": time.time(), "tag": "start", **gemini_quota()})
    for path in a.sessions:
        sid, d, events, plants = build_session(path, a.target, a.out, a.plants)
        print(f"[{sid}] {len(events)} events, ~{tokens_of(events):,} tokens", flush=True)
        for arm in a.arms.split(","):
            q = gemini_quota()
            jappend(os.path.join(a.out, "quota.jsonl"), {"t": time.time(), "tag": f"{sid}.{arm}", **q})
            if q["five_hour_left"] is not None and q["five_hour_left"] < a.min_5h:
                print(f"stop: Gemini 5-hour quota left {q['five_hour_left']}% < {a.min_5h}%", flush=True)
                return
            view, meta = build_view(arm, events, d)
            werr = sum(1 for c in meta["writer_calls"] if c.get("error"))
            print(f"  [{arm}] view ~{meta['view_tokens']:,} tokens, {meta['events']} events, built in {meta['build_secs']}s"
                  + (f"  WRITER FAILED {werr}/{len(meta['writer_calls'])} (Lean records; exclude this view)" if werr else ""), flush=True)
            next_id = events[-1]["id"] + 1
            todo = [p for p in plants if (sid, arm, p["pid"]) not in done]

            def probe(p):
                prompt = view + f"\n\n[log:{next_id}] USER: {p['probe']}"
                g = gemini(READER_SYSTEM, prompt)
                ok = check(p, g.get("text"))
                present = all(re.search(m, view, re.I) for m in p["must"])
                row = {"sid": sid, "arm": arm, "pid": p["pid"], "cls": p["cls"], "pass": ok, "present": present,
                       "answer": (g.get("text") or "")[:600], "error": g.get("error"), "usage": g.get("usage"), "secs": g.get("secs")}
                if not ok and not g.get("error"):
                    if not present:
                        row["cause"] = "dropped_by_writer" if arm in ("levels", "levels_old", "pieoq") else ("dropped_by_design" if arm == "lean" else "dropped")
                    else:
                        h = haiku(READER_SYSTEM, prompt)
                        hok = check(p, h.get("text"))
                        row.update(cause="reader" if hok else "layout", haiku_answer=(h.get("text") or "")[:600],
                                   haiku_usage=h.get("usage"), haiku_error=h.get("error"))
                return row

            with ThreadPoolExecutor(max_workers=a.probe_par) as ex:  # each Gemini call is its own Pi process
                for row in ex.map(probe, todo):
                    jappend(res_path, row)
                    print(f"    {row['pid']}: {'PASS' if row['pass'] else 'fail'}{'' if row['pass'] else ' (' + str(row.get('cause') or row.get('error')) + ')'}", flush=True)
    jappend(os.path.join(a.out, "quota.jsonl"), {"t": time.time(), "tag": "end", **gemini_quota()})


if __name__ == "__main__":
    main()
