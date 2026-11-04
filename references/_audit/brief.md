# Difference audit: what waku and diri do that zeron lacks or does worse

## Context

Daemon is a thin fork of **zeron**: a Rust/GPUI desktop app for running and
supervising coding agents (Claude, Codex, ...). Two other Rust/GPUI agent
desktop apps, **waku** and **diri**, are donors. The user wants every behavior
and mechanism the donors have that zeron lacks or does worse, to decide what to
build on top of the fork. The user runs Windows.

Your working directory holds three read-only repositories at their latest
upstream commits:

| Root | Role | Notes |
| --- | --- | --- |
| `zeron/` | base | Rust in `zeron/crates/*`; app in `zeron/apps/zeron` |
| `waku/` | donor | Rust in `waku/src` and `waku/crates/*` |
| `diri/` | donor | Rust in `diri/diri/crates/*`; Swift (`diri/Sources`) is the macOS shell |

`_audit/context/` holds an older audit (Aug–Sep 2026). It is a **map**, never
evidence: all three codebases have moved since.

This is a **read-only audit**. Read, search and use `git log`/`git show`.
Leave every file as it is, and skip builds, tests and running the apps.

## Steps

1. **Inventory.** In your area, list every user-visible feature and every
   mechanism the donors implement: how they render, schedule frames, stream,
   store, bound memory, recover, cancel, test. Done when every starting module
   in your prompt has been opened and accounted for in the Coverage table.
2. **Counterpart.** For each item find zeron's counterpart. Search by
   behavior, not by name: zeron may call it something else or put it in
   another crate. Done when each item has zeron evidence (`path:line`) or a
   recorded absence naming at least two distinct searches you ran.
3. **Verdict.** Classify each item:
   - `zeron-lacks`: zeron has no counterpart.
   - `zeron-weaker`: zeron has it, the donor's version is better in a way you
     can state concretely.
   - `different`: real trade-off, neither clearly better; state the trade.
   - `zeron-equal-or-better`: list briefly in the final table.
4. **Report** in the format below, on stdout, and nothing else.

## Evidence rules

- Every claim cites `path:line` in the repository it is about.
- Read the code. Names, commit titles, comments and docs are leads; the code
  is the evidence.
- When you could not confirm something, write **unverified** and say what you
  would check.
- For mechanisms, describe both sides concretely: data flow, what runs per
  frame or per event, threads and executors, bounds and caps, failure and
  recovery. A reader must be able to judge which design is better from your
  text alone.

## Report format

```markdown
## <WP id> <area> — <your model name>

### Findings

#### F1. <short title>
- **Donor:** waku | diri | both · **Kind:** feature | architecture | behavior · **Verdict:** zeron-lacks | zeron-weaker | different
- **Donor does:** <2–6 sentences at mechanism level>. Evidence: `path:line`, …
- **Zeron does:** <2–6 sentences, or "absent — searched `q1`, `q2` in `zeron/crates/…`">. Evidence: `path:line`, …
- **Value for an agent desktop app:** high | medium | low — <one line why>
- **Windows:** does the donor's version work on Windows? yes | no | unknown — <evidence>
- **New since the old audit:** yes | no

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |

### Coverage

| Starting module | Read: full / partial / not | Note |
| --- | --- | --- |
```

Order findings by value, highest first.
