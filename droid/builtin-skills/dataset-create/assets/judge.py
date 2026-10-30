#!/usr/bin/env python3
"""All-must-pass yes/no LLM judge for Harbor tasks.

Outcome: any "no" is fail, all "yes" is pass, anything else (including
"cannot_verify") is unverified. Only pass writes reward 1.

--sandbox                  (in tests/test.sh) grade the diff of /app against
                           /opt/original with `/opt/judge/droid exec -m
                           $JUDGE_MODEL`, authenticated by FACTORY_API_KEY.
--local FILE --model M     (on the authoring computer) grade diff FILE with
                           `droid exec -m M`.
"""
import json, os, pathlib, re, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
EXCLUDE = ["node_modules", ".venv", "__pycache__", ".git", "*.pyc", ".pytest_cache", "dist"]
LOGS = pathlib.Path("/logs/verifier")
DROID = "/opt/judge/droid"
ANSWERS = ("yes", "no", "cannot_verify")


def prompt(diff):
    crit = json.loads((HERE / "criteria.json").read_text())["criteria"]
    numbered = "\n".join(f"{i + 1}. {c}" for i, c in enumerate(crit))
    return f"""You grade one attempt at a task. Answer each question about the ATTEMPT with yes, no, or cannot_verify.
The reference is one correct answer, not the only one: do not require its wording, structure, or format.
Answer yes only when the attempt clearly satisfies the question; a confident wrong claim is a no.
Answer cannot_verify only when the attempt does not show enough to decide. An empty attempt fails every question.

<instruction>
{(HERE / 'instruction.md').read_text()}
</instruction>

<reference>
{(HERE / 'reference.md').read_text()[:60000]}
</reference>

<attempt_diff>
{diff[:80000] if diff.strip() else '(empty: nothing changed)'}
</attempt_diff>

<questions>
{numbered}
</questions>

Reply with only JSON: {{"answers": [{{"n": 1, "answer": "yes", "why": "one sentence"}}]}} with one entry per question.""", len(crit)


def grade(text, n):
    m = re.search(r"\{.*\}", text, re.S)
    try:
        answers = json.loads(m.group(0))["answers"] if m else []
    except (ValueError, KeyError):
        answers = []
    got = [str(a.get("answer", "")).lower() for a in answers]
    if "no" in got:
        outcome = "fail"
    elif len(got) == n and all(a == "yes" for a in got):
        outcome = "pass"
    else:
        outcome = "unverified"
    return outcome, answers


def write(outcome, answers):
    (LOGS / "judge.json").write_text(json.dumps({"outcome": outcome, "answers": answers}, indent=1))
    (LOGS / "reward.txt").write_text("1\n" if outcome == "pass" else "0\n")
    print(json.dumps({"outcome": outcome, "answers": answers}, indent=1))


def sandbox():
    LOGS.mkdir(parents=True, exist_ok=True)
    args = ["diff", "-ruN"] + [f"--exclude={e}" for e in EXCLUDE] + ["/opt/original", "/app"]
    diff = subprocess.run(args, capture_output=True, text=True).stdout
    (LOGS / "judge_input.diff").write_text(diff)
    key, model = os.environ.get("FACTORY_API_KEY"), os.environ.get("JUDGE_MODEL")
    if not (key and model and os.access(DROID, os.X_OK)):
        print(f"JUDGE_UNAVAILABLE: FACTORY_API_KEY, JUDGE_MODEL, or {DROID} missing in the verifier environment")
        write("unverified", [])
        return
    text, n = prompt(diff)
    try:
        reply = ask(DROID, model, text, 240, os.path.dirname(DROID))
    except Exception as error:
        print(f"JUDGE_UNAVAILABLE: {error}")
        write("unverified", [])
        return
    write(*grade(reply, n))


def ask(droid, model, text, timeout, parent=None):
    # The attempt is untrusted: the judge gets no file, shell or network tool, and runs under a
    # directory the agent cannot write, so it cannot plant AGENTS.md or .git above it.
    with tempfile.TemporaryDirectory(dir=parent) as d:
        pathlib.Path(d, "p.md").write_text(text)
        out = subprocess.run([droid, "exec", "-m", model, "-o", "json", "--cwd", d, "--only-tools", "TodoWrite", "-f", f"{d}/p.md"], cwd=d, capture_output=True, text=True, timeout=timeout)
    j = json.loads(out.stdout)
    if out.returncode or j.get("is_error"):
        raise RuntimeError(f"droid exec failed: {str(j.get('result'))[:300]}")
    return j.get("result") or ""


def local(path, model):
    diff = pathlib.Path(path).read_text(errors="replace") if path != "-" else sys.stdin.read()
    text, n = prompt(diff)
    outcome, answers = grade(ask("droid", model, text, 900), n)
    print(json.dumps({"outcome": outcome, "reward": int(outcome == "pass"), "answers": answers}, indent=1))


if __name__ == "__main__":
    argv = sys.argv[1:]
    if argv == ["--sandbox"]:
        sandbox()
    elif len(argv) == 4 and argv[0] == "--local" and argv[2] == "--model":
        local(argv[1], argv[3])
    else:
        sys.exit(__doc__)
