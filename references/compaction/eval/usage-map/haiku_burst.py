# Haiku burst: ~47 writer-sized calls (~43k tokens each, ~2M total), caching off, exact usage per call.
import json, os, subprocess, shutil, sys, time
pay = sys.argv[1]
exe = shutil.which("claude") or shutil.which("claude.cmd")
env = dict(os.environ, DISABLE_PROMPT_CACHING="1")
chunks = [(n, k) for k in range(4) for n in ["pi", "jcode", "oh-my-pi", "deepseek-harness", "headlong"]]
log = open("haiku_burst.jsonl", "a", encoding="utf-8")
tot, start = 0, time.time()
for i in range(47):
    n, k = chunks[i % len(chunks)]
    chunk = open(os.path.join(pay, f"{n}.txt"), encoding="utf-8").read()[k*100_000:(k+1)*100_000]
    t0 = time.time()
    r = subprocess.run([exe, "-p", "--model", "haiku", "--system-prompt", "You summarize code spans.", "--tools", "",
                        "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"],
                       input=(chunk + f"\n\nSummary #{i}: write 3 sentences on what the code above does.").encode(),
                       capture_output=True, env=env, timeout=300)
    try: d = json.loads(r.stdout.decode("utf-8", "replace"))
    except Exception: d = {}
    u = d.get("usage", {})
    t = (u.get("input_tokens") or 0) + (u.get("output_tokens") or 0); tot += t
    log.write(json.dumps({"i": i, "secs": round(time.time()-t0, 1), "input": u.get("input_tokens"), "cache_write": u.get("cache_creation_input_tokens"),
                          "output": u.get("output_tokens"), "cost_usd": d.get("total_cost_usd"), "error": d.get("is_error")}) + "\n"); log.flush()
print(json.dumps({"calls": 47, "tokens": tot, "minutes": round((time.time()-start)/60, 1)}))
