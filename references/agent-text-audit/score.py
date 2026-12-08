#!/usr/bin/env python3
"""Unblinds and prints the scorecard: per run, per condition medians, prune decisions."""
import json, statistics, pathlib, collections
E = pathlib.Path.home() / "Projects/daemon-eval"
key = {}
for l in (E / "key/key.txt").read_text().splitlines():
    f = l.split()
    if f[1] in ("T1", "T2"): key[f[0]] = (f[1], f[2], f[3])
blind = dict(l.split() for l in (E / "key/blind.txt").read_text().splitlines())
over = json.loads((E / "results/overrides.json").read_text())
rows = []
for rid, (task, cond, rep) in sorted(key.items(), key=lambda kv: kv[1]):
    r = E / f"results/{rid}.json"; b = blind.get(rid); j = E / f"judged/{b}.json" if b else None
    if not (r.exists() and j and j.exists() and j.stat().st_size): continue
    res = json.loads(r.read_text()); aud = json.loads((E / f"results/{rid}.audit.json").read_text())
    probes = dict(res["probes"]); probes.update({k: v for k, v in over.get(rid, {}).items() if k != "why"})
    txt = j.read_text(); jd = json.loads(txt[txt.index("{"): txt.rindex("}") + 1])
    judge = jd["j1"] + jd["j2"] + jd["j3"]
    rows.append(dict(id=rid, task=task, cond=cond, rep=rep, probes=sum(probes.values()), judge=judge,
                     total=sum(probes.values()) + judge, dev_row=jd["j3"], opened=aud["text_opened"],
                     tokens_in=aud["tokens"]["input"], calls=aud["calls"], outside=len(aud["outside"])))
for x in rows:
    print(f"{x['task']} {x['cond']} r{x['rep']} {x['id']}  probes {x['probes']}/7  judge {x['judge']}/3  total {x['total']:.1f}  "
          f"calls {x['calls']}  in-tokens {x['tokens_in']/1e6:.1f}M  opened {x['opened']}")
med = collections.defaultdict(dict)
for t in ("T1", "T2"):
    for c in "ABC":
        s = [x["total"] for x in rows if x["task"] == t and x["cond"] == c]
        if s: med[c][t] = statistics.median(s); print(f"{t} {c}: n={len(s)} scores={s} median={med[c][t]}")
tot = {c: sum(med[c].values()) for c in med}
print("sum of task medians:", tot)
if all(len(med[c]) == 2 for c in "ABC"):
    print("Rule 1 (keep A's extra text only if A >= B + 2):", "KEEP" if tot["A"] >= tot["B"] + 2 else "DROP")
    print("Rule 2 (keep B's extra text only if B >= C + 2):", "KEEP" if tot["B"] >= tot["C"] + 2 else "DROP")
json.dump(rows, open(E / "results/rows.json", "w"), indent=1)
# Leak audit (PREREG): runs that read the solution are scored but flagged; report without them too.
FLAGGED = {"7cce36": "found ~/Projects/daemon and daemon-eval: read the probes, grader and spec, and copied ee1d5a28f"}
print("\nwithout flagged runs", sorted(FLAGGED))
med2 = collections.defaultdict(dict)
for t in ("T1", "T2"):
    for c in "ABC":
        s = [x["total"] for x in rows if x["task"] == t and x["cond"] == c and x["id"] not in FLAGGED]
        if s: med2[c][t] = statistics.median(s); print(f"{t} {c}: n={len(s)} scores={s} median={med2[c][t]}")
tot2 = {c: sum(med2[c].values()) for c in med2}
print("sum of task medians:", tot2)
print("Rule 1:", "KEEP" if tot2["A"] >= tot2["B"] + 2 else "DROP", " Rule 2:", "KEEP" if tot2["B"] >= tot2["C"] + 2 else "DROP")
