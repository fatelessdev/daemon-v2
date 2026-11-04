import glob, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) + "/harness")
from loader import load_claude_code
from common import tokens_of
rows = []
for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
    if os.path.getsize(f) < 200_000:
        continue
    raw = open(f, encoding="utf-8", errors="replace").read()
    taint = any(w in raw for w in ("plants.py", "make_plants", "references/compaction", "references\\compaction"))
    try:
        ev = load_claude_code(f)
    except Exception as e:
        continue
    rows.append({"f": f, "tok": tokens_of(ev), "events": len(ev), "proj": os.path.basename(os.path.dirname(f)), "taint": taint})
rows.sort(key=lambda r: -r["tok"])
json.dump(rows, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "session_sizes.json"), "w"), indent=1)
for r in rows:
    print(f"{r['tok']:>10,} {r['events']:>6} {'T' if r['taint'] else ' '} {r['proj'][:40]} {os.path.basename(r['f'])[:8]}")
