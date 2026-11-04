import glob, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) + "/harness")
from loader import load_codex
from common import tokens_of
rows = []
for f in glob.glob(os.path.expanduser("~/.codex/sessions/*/*/*/*.jsonl")):
    if os.path.getsize(f) < 5_000_000:
        continue
    ev = load_codex(f)
    raw_hit = False
    rows.append({"f": f, "tok": tokens_of(ev), "events": len(ev), "user": sum(e["kind"] == "user" for e in ev)})
rows.sort(key=lambda r: -r["tok"])
json.dump(rows, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "codex_sizes.json"), "w"), indent=1)
for r in rows[:40]:
    print(f"{r['tok']:>10,} {r['events']:>6} u{r['user']:>4} {os.path.basename(r['f'])[7:60]}")
