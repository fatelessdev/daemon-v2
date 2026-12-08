#!/usr/bin/env python3
"""audit.py <id>: which files the run opened, and anything it reached outside its own tree."""
import json, re, sys, pathlib
E = pathlib.Path.home() / "Projects/daemon-eval"
rid = sys.argv[1]; root = f"/home/fate1ess/w/{rid}"
TEXT = ["AGENTS.md", "MEMORY.md", "GLOSSARY.md", "docs/zgx/HANDOFF.md"]
opened, outside, calls, tokens = set(), [], 0, {"input": 0, "output": 0}
for line in open(E / f"logs/{rid}.jsonl"):
    e = json.loads(line); p = e.get("part", {})
    if e.get("type") == "step_finish":
        t = p.get("tokens") or {}
        tokens["input"] += t.get("input", 0) + (t.get("cache") or {}).get("read", 0); tokens["output"] += t.get("output", 0)
    if not p.get("tool"): continue
    calls += 1
    inp = (p.get("state") or {}).get("input") or {}
    blob = json.dumps(inp)
    for path in re.findall(r"/home/fate1ess[^\s\"'`;|)]*", blob):
        if not path.startswith(root): outside.append(path)
    if re.search(r"\bgit (log|show|reflog|fetch|clone)\b|\.\./\.\.|~/|\$HOME", blob): outside.append(blob[:160])
    target = inp.get("path") or inp.get("filePath") or ""
    if p["tool"] == "read":
        opened.add(target.replace(root + "/", ""))
    elif p["tool"] == "shell":
        cmd = inp.get("command", "")
        for t in TEXT + ["references/re/factory-map.md", "references/factory-deviations.md"]:
            if t in cmd: opened.add(t + " (shell)")
        for m in re.findall(r"(references/re/[\w./-]+|docs/[\w./-]+\.md)", cmd): opened.add(m + " (shell)")
print(json.dumps({"id": rid, "calls": calls, "tokens": tokens,
                  "text_opened": sorted(o for o in opened if any(o.startswith(t) for t in TEXT)),
                  "docs_opened": sorted(o for o in opened if o.startswith(("docs/", "references/"))),
                  "outside": outside[:10]}))
