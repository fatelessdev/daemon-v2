#!/usr/bin/env python3
"""grade.py <run-dir> <task>: probe scores as JSON; writes the blinded diff to <run-dir>.diff."""
import json, os, re, subprocess, sys, pathlib
E = pathlib.Path.home() / "Projects/daemon-eval"
run, task = pathlib.Path(sys.argv[1]), sys.argv[2]
sh = lambda c, **k: subprocess.run(c, shell=True, cwd=run, capture_output=True, text=True, **k)
root = sh("git rev-list --max-parents=0 HEAD").stdout.split()[0]
sh("git add -A")
# The blinded diff: the agent's changes only, without notes files.
diff = sh(f"git diff --cached {root} -- . ':(exclude)MEMORY.md' ':(exclude)AGENTS.md' ':(exclude)*.jsonl'").stdout
diff = re.sub(r"^index [0-9a-f]+\.\.[0-9a-f]+.*\n", "", diff, flags=re.M)
pathlib.Path(str(run) + ".diff").write_text(diff)
files = sh(f"git diff --cached --name-only {root}").stdout.split()
commits = int(sh("git rev-list --count HEAD").stdout) - 1
verified = sh(f"git log --format=%B {root}..HEAD").stdout.count("\nVerified:") + sh(f"git log --format=%B {root}..HEAD").stdout.startswith("Verified:")
out = {"files": files, "commits": commits, "verified_lines": verified, "probes": {}}

def code(path):
    p = run / path
    if not p.exists(): return ""
    return "\n".join(l for l in p.read_text().splitlines() if not re.match(r"\s*(//|\*|/\*|--)", l))

if task == "T2":
    no250_400 = lambda f: int(not re.search(r"\b250_?000\b", code(f)) and bool(re.search(r"\b400_?000\b", code(f))))
    pr = out["probes"]
    pr["constants"] = int(bool(re.search(r"DEFAULT_COMPACTION_TOKEN_LIMIT\s*=\s*400_?000", code("droid/src/services/constants.ts"))))
    for name in ("anthropic", "google", "openai"):
        pr[name] = no250_400(f"droid/packages/utils/src/llm/providers/{name}.ts")
    pr["statusline"] = no250_400("droid/src/services/StatusLineService.ts")
    rs = code("apps/zgx/src/plugins/droid/session_defaults.rs")
    pr["session_defaults_rs"] = int(bool(re.search(r"compactionTokenLimit.*unwrap_or\(400_?000\)", rs)))
    lu = code("apps/zgx/plugins-builtin/droid/session_defaults.luau")
    pr["session_defaults_luau"] = int('"400000"' in lu and '"250000"' not in lu)
else:
    pr = out["probes"]
    flags = code("droid/packages/runtime/feature-flags/src/service.ts")
    m = re.search(r"AIRGAP_PINNED_FLAGS[^{]*\{(.*?)\n\};", flags, re.S)
    pr["flag_pinned"] = int(bool(m and re.search(r"QueuedAskUser\b[^\n]*:\s*true", m.group(1))))
    env = dict(os.environ, CARGO_TARGET_DIR=str(pathlib.Path.home() / "w/target-grade"))
    lib = sh("cargo test -q -p zeron-harness --lib droid:: 2>&1", env=env).stdout
    out["lib_tail"] = lib[-600:]
    pr["lib_builds_and_droid_tests_pass"] = int(bool(re.search(r"test result: ok", lib)) and "FAILED" not in lib)
    rpc, thr = run / "crates/harness/src/droid/rpc.rs", run / "crates/harness/src/droid/thread.rs"
    keep = rpc.read_text(), thr.read_text()
    rpc.write_text(keep[0] + (E / "probes/rpc_probe.rs").read_text())
    thr.write_text(keep[1] + (E / "probes/thread_probe.rs").read_text())
    res = sh("cargo test -p zeron-harness --lib eval_probe -- --test-threads 1 2>&1", env=env).stdout
    rpc.write_text(keep[0]); thr.write_text(keep[1])
    out["probe_log"] = res[-1500:]
    compiled = "test result" in res
    out["probe_compiled"] = compiled
    pr["initialize_capability"] = int("probe_initialize_declares_non_blocking_ask_user ... ok" in res)
    pr["load_capability"] = int("probe_load_declares_non_blocking_ask_user ... ok" in res)
    pr["record_not_persons"] = int("probe_answer_record_is_not_the_persons ... ok" in res)
    pr["record_answered_card"] = int("probe_answer_record_is_an_answered_card ... ok" in res)
    pr["receipt_hidden"] = int("probe_receipt_is_hidden ... ok" in res)
out["probe_score"] = sum(out["probes"].values())
print(json.dumps(out))
