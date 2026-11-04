"""Re-apply check() to stored answers; drop errored rows so run.py redoes them. Usage: rescore.py RUN_DIR"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from plants import make_plants, check
out = sys.argv[1]; path = os.path.join(out, "results.jsonl")
rows = [json.loads(l) for l in open(path, encoding="utf-8")]
keep, flipped, dropped = [], 0, 0
for r in rows:
    if r.get("error") or not r.get("answer"):
        dropped += 1; continue
    p = {x["pid"]: x for x in make_plants(r["sid"])}[r["pid"]]
    ok = check(p, r["answer"])
    if ok != r["pass"]:
        flipped += 1; r["pass"] = ok
        if ok: r.pop("cause", None)
    keep.append(r)
os.replace(path, path + ".bak")
with open(path, "w", encoding="utf-8") as f:
    for r in keep: f.write(json.dumps(r, ensure_ascii=False) + "\n")
print(f"rows {len(rows)}: flipped {flipped}, dropped for re-run {dropped}")
