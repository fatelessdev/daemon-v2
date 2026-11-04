# Haiku usage map: 6 writer-sized calls (~25k tokens each, unique text), exact usage per call.
import json, os, subprocess, shutil, time
exe = shutil.which("claude") or shutil.which("claude.cmd")
names = ["pi", "jcode", "oh-my-pi", "deepseek-harness", "headlong", "pi"]
log = open("haiku_results.jsonl", "a", encoding="utf-8")
env = dict(os.environ, DISABLE_PROMPT_CACHING="1")
for i, n in enumerate(names):
    text = open(f"payloads/{n}.txt", encoding="utf-8").read()
    chunk = text[(i // 5) * 100_000:(i // 5) * 100_000 + 100_000]
    prompt = chunk + "\n\nWrite a 3-sentence summary of what the code above does."
    t0 = time.time()
    r = subprocess.run([exe, "-p", "--model", "haiku", "--system-prompt", "You summarize code spans.",
                        "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"],
                       input=prompt.encode("utf-8"), capture_output=True, env=env, timeout=300)
    try: d = json.loads(r.stdout.decode("utf-8", "replace"))
    except Exception: d = {"raw": r.stdout.decode("utf-8", "replace")[:300], "err": r.stderr.decode("utf-8", "replace")[:300]}
    u = d.get("usage", {})
    row = {"i": i, "secs": round(time.time() - t0, 1), "input": u.get("input_tokens"), "cache_write": u.get("cache_creation_input_tokens"),
           "cache_read": u.get("cache_read_input_tokens"), "output": u.get("output_tokens"), "cost_usd": d.get("total_cost_usd"),
           "error": d.get("is_error") or d.get("err")}
    log.write(json.dumps(row) + "\n"); log.flush(); print(json.dumps(row), flush=True)
