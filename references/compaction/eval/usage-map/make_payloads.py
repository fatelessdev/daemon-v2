# Build distinct ~400k-char text payloads from public open-source code already cloned for this research.
import os, sys
root = sys.argv[1]
repos = ["pi", "jcode", "oh-my-pi", "deepseek-harness", "headlong"]
os.makedirs("payloads", exist_ok=True)
for name in repos:
    buf, size = [], 0
    for dp, dn, fn in os.walk(os.path.join(root, name)):
        dn[:] = sorted(d for d in dn if d not in (".git", "node_modules", "dist", "target"))
        for f in sorted(fn):
            if not f.endswith((".ts", ".rs", ".py", ".md")): continue
            try: t = open(os.path.join(dp, f), encoding="utf-8").read()
            except Exception: continue
            buf.append(f"=== {os.path.relpath(os.path.join(dp, f), root)}\n{t}\n"); size += len(t)
            if size > 400_000: break
        if size > 400_000: break
    text = "".join(buf)[:400_000]
    open(f"payloads/{name}.txt", "w", encoding="utf-8").write(text)
    print(name, len(text))
