#!/usr/bin/env python3
"""Daemon's agent rules that a machine can check, so AGENTS.md need not say them.

  python3 -I scripts/check-agent-rules.py              # every repo check
  python3 -I scripts/check-agent-rules.py commit-msg F [SHA] # commit-msg hook; SHA in CI

Exit 1 and one line per problem when a rule is broken.
"""
import pathlib, re, shutil, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
# Folders `scripts/unpack-re.sh` makes from the zips; git ignores them.
UNPACKED = ("references/re/factory-re/", "references/re/droid-re/")
# Words inside a backticked span that are not repo paths.
PLACEHOLDER = re.compile(r"[<>…*{}$]|^/|://|^\.\.?/")


def tracked_top_level():
    out = subprocess.run(["git", "-C", str(ROOT), "ls-files"], capture_output=True, text=True, check=True).stdout
    return {line.split("/", 1)[0] for line in out.splitlines()} | {".claude"}


def doc_paths(doc="AGENTS.md"):
    """Every repo path AGENTS.md names exists (a dead path sends agents nowhere)."""
    tops, problems = tracked_top_level(), []
    for n, line in enumerate((ROOT / doc).read_text().splitlines(), 1):
        for span in re.findall(r"`([^`]+)`", line):
            for word in span.split():
                path = word.rstrip(".,;:)")
                if PLACEHOLDER.search(path) or path.split("/", 1)[0] not in tops:
                    continue
                if path.startswith(UNPACKED) or (ROOT / path).exists():
                    continue
                problems.append(f"{doc}:{n}: `{path}` does not exist")
    return problems


def memory_index(doc="MEMORY.md"):
    """MEMORY.md's index and its entries match one to one, and every [[link]] has an entry."""
    text = (ROOT / doc).read_text()
    index = re.findall(r"^- \[([^\]]+)\]\(#([^)]+)\)", text, re.M)
    heads = re.findall(r"^## (\S+)\s*$", text, re.M)
    heads = [h for h in heads if h != "Index"]
    problems = [f"{doc}: index entry [{a}](#{b}) names two different things" for a, b in index if a != b]
    listed = {b for _, b in index}
    problems += [f"{doc}: index lists #{h} but there is no '## {h}'" for h in sorted(listed - set(heads))]
    problems += [f"{doc}: '## {h}' is missing from the index" for h in sorted(set(heads) - listed)]
    problems += [f"{doc}: two entries are named '{h}'" for h in sorted({h for h in heads if heads.count(h) > 1})]
    problems += [f"{doc}: [[{l}]] points at no entry" for l in sorted(set(re.findall(r"\[\[([^\]]+)\]\]", re.sub(r"`[^`]*`", "", text))) - set(heads))]
    return problems


def deviation_rows(doc="references/factory-deviations.md"):
    """Each deviation row has its six cells filled, and numbers only go up.

    A `|` inside a cell must be written `\\|`, or GitHub splits the row there."""
    problems, last = [], 0
    for n, line in enumerate((ROOT / doc).read_text().splitlines(), 1):
        if not re.match(r"^\| *\d", line):
            continue
        cells = [c.strip() for c in re.split(r"(?<!\\)\|", line.strip())[1:-1]]
        if len(cells) != 6:
            problems.append(f"{doc}:{n}: row has {len(cells)} cells, not 6 (escape a '|' inside a cell as '\\|')")
            continue
        num = int(cells[0])
        if num <= last:
            problems.append(f"{doc}:{n}: row {num} comes after row {last}")
        last = num
        for name, cell in zip(("What Daemon does", "What Factory does", "Why", "Decided by", "State"), cells[1:]):
            if not cell:
                problems.append(f"{doc}:{n}: row {num} has no '{name}'")
    return problems


def theme_colours(folder="apps/zgx/plugins-builtin/droid"):
    """Daemon's Droid plugin draws with Zeron's theme tokens, never a colour of its own.

    "#00000000" (clear) is allowed: it is how Zeron's own ds says "no fill"."""
    literal = re.compile(r"[\"']#(?!00000000[\"'])[0-9a-fA-F]{3,8}[\"']|\brgba?\s*\(")
    problems = []
    for f in sorted((ROOT / folder).rglob("*.luau")):
        for n, line in enumerate(f.read_text().splitlines(), 1):
            if literal.search(line.split("--", 1)[0]):
                problems.append(f"{f.relative_to(ROOT)}:{n}: a raw colour; use a theme token")
    return problems


def commit_lines(path):
    lines = [l for l in pathlib.Path(path).read_text().splitlines() if not l.startswith("#")]
    return [] if not lines or re.match(r"(Merge |fixup! |squash! |amend! )", lines[0]) else lines


def commit_msg(path, files):
    """Every commit says how it was verified, on a line starting 'Verified:'.

    A commit that changes Factory's own code (droid/src, droid/packages) is a
    difference from Factory: it adds or updates its row in
    references/factory-deviations.md, or says why none is needed on a line
    starting 'Deviation:' (an import of Factory's source, a build fix)."""
    lines = commit_lines(path)
    if not lines:
        return []
    problems = []
    if not any(l.startswith("Verified:") for l in lines):
        problems.append("commit message: add a line 'Verified: <the tests run, an in-app check, or not verified>'")
    if any(re.match(r"droid/(src|packages)/", f) for f in files) \
            and "references/factory-deviations.md" not in files \
            and not any(l.startswith("Deviation:") for l in lines):
        problems.append("commit changes droid/ (Factory's code) without its row in references/factory-deviations.md; "
                        "add the row, or a line 'Deviation: <row N, or why none is needed>'")
    return problems


def unformatted_new_rust():
    """New .rs files staged in this commit are rustfmt-formatted (edition 2024)."""
    files = subprocess.run(
        ["git", "-C", str(ROOT), "diff", "--cached", "--name-only", "--diff-filter=A", "--", "*.rs"],
        capture_output=True, text=True, check=True,
    ).stdout.splitlines()
    if not files:
        return []
    if not shutil.which("rustfmt"):
        print("rustfmt not found; skipping format check for new Rust files", file=sys.stderr)
        return []
    res = subprocess.run(["rustfmt", "--edition", "2024", "--check", *files], cwd=ROOT, capture_output=True, text=True)
    if res.returncode == 0:
        return []
    dirty = {pathlib.Path(p).resolve() for p in re.findall(r"^Diff in (.+?)(?::\d+| at line \d+):$", res.stdout, re.M)}
    bad = [f for f in files if (ROOT / f).resolve() in dirty]
    return [f"new Rust files are not formatted: run rustfmt --edition 2024 {' '.join(bad)}"] if bad else []


def changed_files(commit=None):
    cmd = ["git", "-C", str(ROOT)] + (["show", "--name-only", "--format=", commit] if commit else ["diff", "--cached", "--name-only"])
    return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.split()


def main(argv):
    if argv[:1] == ["commit-msg"]:
        # commit-msg MSGFILE [COMMIT]: the staged files, or COMMIT's files (CI).
        problems = commit_msg(argv[1], changed_files(argv[2] if len(argv) > 2 else None))
        if len(argv) <= 2 and commit_lines(argv[1]):
            problems += unformatted_new_rust()
    else:
        checks = {"AGENTS.md": doc_paths, "MEMORY.md": memory_index, "references/factory-deviations.md": deviation_rows}
        problems = [p for doc, check in checks.items() if (ROOT / doc).exists() for p in check()]
        problems += theme_colours()
    for p in problems:
        print(p)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
