# Gemini quota map: same 100k prefix x4 (cache hits) vs 4 different 100k prefixes (no cache).
import json, os, re, sys, time
sys.path.insert(0, sys.argv[1])
from pirpc import Pi
os.environ["ANTIGRAVITY_NO_EXTRA_TOOLS"] = "1"
BASE = ["--no-session", "--model", "antigravity/gemini-3.8-flash", "--thinking", "low",
        "--system-prompt", "Answer in as few words as possible.", "--no-tools", "--no-skills", "--no-context-files"]
log = open("gemini_results.jsonl", "a", encoding="utf-8")
def rec(**k):
    k["t"] = time.time(); log.write(json.dumps(k) + "\n"); log.flush(); print(json.dumps(k)[:400], flush=True)

def quota(tag):
    pi = Pi(["--no-session", "--model", "antigravity/gemini-3.8-flash"]); pi.collect(timeout=20, quiet=4)
    pi.send({"type": "prompt", "message": "/antigravity.usage"})
    ev = pi.collect(timeout=90, quiet=10); pi.close()
    txt = "\n".join(e.get("message", "") for e in ev if e.get("method") == "notify")
    gem = txt.split("Claude and GPT")[0]
    wk = re.search(r"Weekly Limit Remaining: ([\d.]+)%", gem); fh = re.search(r"Five Hour Limit Remaining: ([\d.]+)%", gem)
    rec(kind="quota", tag=tag, weekly_left=float(wk.group(1)) if wk else None, five_hour_left=float(fh.group(1)) if fh else None)

def find_usage(ev):
    found = []
    def walk(x):
        if isinstance(x, dict):
            u = x.get("usage")
            if isinstance(u, dict) and "input" in u: found.append(u)
            for v in x.values(): walk(v)
        elif isinstance(x, list):
            for v in x: walk(v)
    for e in ev:
        if e.get("type") in ("message_end", "turn_end", "agent_end"): walk(e)
    return found[-1] if found else None

def call(tag, payload, q):
    pi = Pi(BASE); pi.collect(timeout=20, quiet=4)
    t0 = time.time()
    pi.send({"type": "prompt", "message": payload + "\n\nQuestion: " + q})
    ev = pi.collect(until=lambda e: e.get("type") == "agent_end", timeout=300)
    pi.close()
    errs = [e for e in ev if "error" in json.dumps(e).lower()][:2]
    rec(kind="call", tag=tag, secs=round(time.time() - t0, 1), usage=find_usage(ev),
        types=sorted({e.get("type") for e in ev}), err=json.dumps(errs)[:300] if errs else None)

P = {n: open(f"payloads/{n}.txt", encoding="utf-8").read() for n in ["pi", "jcode", "oh-my-pi", "deepseek-harness", "headlong"]}
quota("start")
call("tiny", "Say OK.", "Reply OK.")
qs = ["Name the first file path listed above.", "Name the second file path listed above.",
      "Name the third file path listed above.", "Name the last file path listed above."]
for i, q in enumerate(qs): call(f"same-{i}", P["pi"], q)
quota("after-same")
for n in ["jcode", "oh-my-pi", "deepseek-harness", "headlong"]: call(f"diff-{n}", P[n], qs[0])
quota("after-diff")
