import json, sys
sys.path.insert(0, sys.argv[1])
from pirpc import Pi
pi = Pi(["--no-session", "--model", "antigravity/gemini-3.8-flash"])
pi.collect(timeout=20, quiet=4)
pi.send({"type": "prompt", "message": "/antigravity.usage"})
ev = pi.collect(timeout=90, quiet=10)
pi.close()
for e in ev:
    s = json.dumps(e)
    if e.get("type") in ("_stderr",) or any(k in s.lower() for k in ("quota", "remaining", "reset", "usage", "notify", "error")):
        print(s[:1500])
print("events", len(ev), sorted({e.get("type") for e in ev}))
