"""Route test: one long session, writer-only scoring, no reader.

  haiku50  Levels, Haiku writes a record every 50k of growth from its span + ledger (= write early; apply time
           does not change what a record keeps)
  opus250  Levels compacted in the main conversation: when the view reaches 250k, Opus (medium) reads the whole
           view and writes the record for the raw part
  dry      both triggers with a stub writer (no model): shows the cuts, and that no plant is carried by code

Prompt test (all at the 250k view trigger, `--design levels|droid|composite --model haiku|opus`, 8 sets over 1M):
  python -I route_test.py --out ../runs/prompt-a --target 1000000 --sets 8 --arm dry SESSION.jsonl
  python -I route_test.py --out ../runs/prompt-a --target 1000000 --sets 8 --design droid --model haiku SESSION.jsonl
  python -I route_test.py --out ../runs/route-a --arm dry SESSION.jsonl
Set CLAUDE_CONFIG_DIR to choose the account `claude -p` bills.
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import policies
from common import est_tokens, jdump, render_event, tokens_of
from loader import load_any, prefix, renumber
from models import claude
from plants import make_plants_v4, insert_sets, present_near
from policies import Composite, CompositeV2, CompositeV2b, CompositeV2c, CompositeV2d, Droid, Levels, LevelsConv, simulate

RANGES = {4: [(0.05, 0.40), (0.05, 0.40), (0.52, 0.80), (0.52, 0.80)],  # two sets per 250k stretch of 500k
          8: [(0.03, 0.20)] * 2 + [(0.26, 0.44)] * 2 + [(0.50, 0.66)] * 2 + [(0.72, 0.84)] * 2}  # of 1M
R_HIST = 40_000  # same history budget for both arms, large enough that 500k rolls nothing up
STUB = lambda s, p: {"text": "<headline>stub</headline>\n<narrative>stub</narrative>\n<summary>stub</summary>"}


def cached(writer, d):
    """Saves each successful writer reply under `d`, keyed by its exact input, and replays it when the same
    input comes again: a run that failed on call k (usage limit) resumes at call k, since calls before it see
    the same inputs. Replayed calls keep their original cost and are marked `cached`."""
    import hashlib
    os.makedirs(d, exist_ok=True)

    def w(s, p):
        f = os.path.join(d, hashlib.sha256((s + "\0" + p).encode("utf-8")).hexdigest()[:20] + ".json")
        if os.path.exists(f):
            return dict(json.load(open(f, encoding="utf-8")), cached=True)
        res = writer(s, p)
        if res.get("text") and not res.get("error"):
            jdump(f, res)
        return res
    return w


def build(path, target, out, n_sets=4):
    d = os.path.join(out, "build")
    ev_path, pl_path = os.path.join(d, "events.json"), os.path.join(d, "plants.json")
    if os.path.exists(ev_path):
        return json.load(open(ev_path, encoding="utf-8")), json.load(open(pl_path, encoding="utf-8"))
    os.makedirs(d, exist_ok=True)
    base = os.path.splitext(os.path.basename(path))[0]
    sid = base.rsplit("-", 5)[-5][:8] if base.startswith("rollout-") else base[:8]
    events = prefix(load_any(path), target)
    plants = make_plants_v4(sid, events, n_sets)
    events = renumber(insert_sets(events, plants, RANGES[n_sets], seed=sid))
    jdump(ev_path, events)
    jdump(pl_path, plants)
    return events, plants


DESIGNS = {"levels": LevelsConv, "droid": Droid, "composite": Composite, "composite_v2": CompositeV2,
           "composite_v2b": CompositeV2b, "composite_v2c": CompositeV2c,
           "composite_v2d": CompositeV2d}


def run_arm(arm, events, writer):
    pol = Levels(writer) if arm == "haiku50" else (LevelsConv(writer, 250_000) if arm in ("opus250", "levels") else DESIGNS[arm](writer, 250_000))
    t0 = time.time()
    view, n, a = simulate(events, pol)
    return pol, view, n, a, round(time.time() - t0, 1)


def score(plants, events, pol, view, a):
    win_id = events[a]["id"] if a < len(events) else events[-1]["id"] + 1
    pos = {}
    for e in events:
        if e.get("plant"):
            pos.setdefault(e["plant"], []).append(e["id"])
    rows = []
    for p in plants:
        ids = pos[p["pid"]]
        row = {"pid": p["pid"], "set": p["set"], "cls": p["cls"], "compacted": max(ids) < win_id,
               "present": present_near(view, p["must"])}
        if not row["present"]:
            rec = next((r for r in pol.records if r["span"][0] <= ids[0] <= r["span"][1]), None)
            rolled = rec is not None and rec.get("rolled") and present_near(rec.get("pre_rollup", ""), p["must"])
            row["cause"] = "lost_in_rollup" if rolled else ("dropped_by_writer" if row["compacted"] else "not_compacted")
        rows.append(row)
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--out", required=True)
    ap.add_argument("--target", type=int, default=500_000)
    ap.add_argument("--arm", choices=["dry", "haiku50", "opus250"])
    ap.add_argument("--design", choices=list(DESIGNS))
    ap.add_argument("--model", choices=["haiku", "sonnet", "opus"])
    ap.add_argument("--effort", default=None)
    ap.add_argument("--sets", type=int, default=4)
    a = ap.parse_args()
    policies.R_HIST = R_HIST
    events, plants = build(a.session, a.target, a.out, a.sets)
    print(f"build: {len(events)} events, ~{tokens_of(events):,} tokens, {len(plants)} plants, "
          f"clashes: {[p['pid'] for p in plants if p['clash']] or 'none'}", flush=True)
    if a.design:
        arms = [a.design]
    else:
        arms = (["haiku50", "opus250"] if a.sets == 4 else list(DESIGNS)) if a.arm == "dry" else [a.arm]
    for arm in arms:
        if a.arm == "dry":
            writer, tag = STUB, f"{arm}.dry"
        elif a.design:
            effort = a.effort or ("medium" if a.model in ("sonnet", "opus") else None)
            tag = f"{arm}.{a.model}"
            writer = cached(lambda s, p: claude(s, p, a.model, effort, timeout=2400), os.path.join(a.out, f"cache.{tag}"))
        else:
            writer = ((lambda s, p: claude(s, p, "haiku", timeout=900)) if arm == "haiku50" else
                      (lambda s, p: claude(s, p, "opus", "medium", timeout=2400)))
            tag = arm
        pol, view, n, cut, secs = run_arm(arm, events, writer)
        errs = [c["error"] for c in pol.calls if c.get("error")]
        rows = score(plants, events, pol, view, cut)
        meta = {"arm": tag, "events": n, "window_start": cut, "view_tokens": est_tokens(view), "secs": secs,
                "records": [dict(span=r["span"], rolled=r["rolled"], narrative_tokens=est_tokens(r["narrative"])) for r in pol.records],
                "summary_tokens": est_tokens(getattr(pol, "summary", "")),
                "ledger_entries": len(pol.entries), "writer_calls": pol.calls, "writer_errors": len(errs),
                "cost": round(sum(c.get("cost") or 0 for c in pol.calls), 3)}
        open(os.path.join(a.out, f"view.{tag}.txt"), "w", encoding="utf-8").write(view)
        jdump(os.path.join(a.out, f"meta.{tag}.json"), meta)
        jdump(os.path.join(a.out, f"score.{tag}.json"), rows)
        kept = sum(r["present"] for r in rows if r["compacted"])
        comp = sum(r["compacted"] for r in rows)
        print(f"[{tag}] {n} events, cuts at {[r['span'][1] for r in pol.records] or cut}, view ~{meta['view_tokens']:,}, "
              f"{secs}s, ${meta['cost']}, writer errors {len(errs)}; compacted plants kept {kept}/{comp}", flush=True)
        if errs:
            print(f"  WRITER FAILED {len(errs)}/{len(pol.calls)}: {errs[0][:200]} (Lean records; result invalid)", flush=True)
        for r in rows:
            print(f"    {r['pid']}: {'kept' if r['present'] else r['cause']}{'' if r['compacted'] else ' (raw)'}", flush=True)


if __name__ == "__main__":
    main()
