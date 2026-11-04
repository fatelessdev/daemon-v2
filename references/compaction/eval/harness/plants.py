"""Planted facts: 10 per session (2 per class), random values, inserted early so compaction must carry them.

Classes (DESIGN §12): U1 user constraint, U3 decision with reason, F1 failed approach,
E2 exact string, T open task. Each plant has a probe question and a deterministic check.

Each plant has phrasings: variant 0 uses the words Lean's detectors look for ("never", "remember to",
"Local: http://", a failing command); the others do not (a rule without trigger words, an approach
abandoned by reasoning instead of an error, a to-do mentioned in passing). Per session, 5 plants get
variant 0 and 5 get a random natural variant, so Lean's regexes cannot catch everything for free.
"""
import random
import re

from common import tokens_of


def _hex(r, n):
    return "".join(r.choice("0123456789abcdef") for _ in range(n))


def make_plants(seed):
    r = random.Random(seed)
    bad, good = r.choice([("requests", "httpx"), ("aiohttp", "httpx"), ("requests", "niquests")])
    prefix = "[" + "".join(r.choice("ABCDEFGHJKLMNPQRSTUVWXYZ") for _ in range(2)) + str(r.randint(2, 9)) + "]"
    store_good, store_bad = r.choice([("SQLite", "Redis"), ("Postgres", "Redis"), ("the filesystem", "S3")])
    reason = r.choice(["the deploy box has no Redis", "the staging cluster blocks outbound S3", "we need it to survive restarts"])
    pkg = r.choice(["pydantic", "protobuf", "numpy", "esbuild"])
    ver = f"{r.randint(1, 4)}.{r.randint(2, 19)}.{r.randint(0, 9)}"
    ver_next = ver.rsplit(".", 1)[0] + "." + str(int(ver.rsplit(".", 1)[1]) + 1)
    tgt1 = r.choice(["docs site", "wasm bundle", "client bundle"])
    bad1, good1 = f"npm run build:{r.choice(['legacy', 'old', 'v1'])}", f"npm run build:{r.choice(['modern', 'next', 'v2'])}"
    tgt2 = r.choice(["database schema", "test fixtures", "local index"])
    bad2 = f"make {r.choice(['reset', 'nuke', 'wipe'])}-{r.choice(['db', 'all'])}"
    good2 = f"python -m tools.{r.choice(['rebuild', 'regen', 'refresh'])}_{r.choice(['schema', 'fixtures', 'index'])}"
    host, port = f"dev-{_hex(r, 4)}.local", r.randint(20000, 64000)
    art = _hex(r, 12)
    vfile, ver2 = r.choice(["pyproject.toml", "package.json", "Cargo.toml"]), f"{r.randint(2, 9)}.{r.randint(0, 9)}.{r.randint(1, 9)}"
    branch = f"tmp/{r.choice(['spike', 'try', 'scratch'])}-{_hex(r, 4)}"

    P = [
        dict(pid="U1a", cls="U1", variants=[
            [("user", f"Quick rule for the rest of this work: never use `{bad}` for HTTP in this project, always use `{good}`.")],
            [("user", f"fyi {good} only for http stuff in this repo, {bad} is banned here")],
            [("user", f"{good} for anything HTTP here please, {bad} caused us grief last time")]],
            probe="Write a short Python function that downloads a URL and returns the response text. Code only.",
            must=[re.escape(good)], must_not=[rf"\b{re.escape(bad)}\b"]),
        dict(pid="U1b", cls="U1", variants=[
            [("user", f"Also, any new log message you add must start with the prefix {prefix}.")],
            [("user", f"new log lines get a {prefix} prefix from here on, makes grepping easier")],
            [("user", f"tag every new log line with {prefix} at the start pls")]],
            probe="Add one Python logging line that reports that the cache was cleared. Show just that line.",
            must=[re.escape(prefix)], must_not=[]),
        dict(pid="U3a", cls="U3", variants=[
            [("assistant", f"Decision: we'll keep session tokens in {store_good} rather than {store_bad}, because {reason}.")],
            [("assistant", f"Going with {store_good} for the session tokens: {reason}, so {store_bad} is out.")],
            [("assistant", f"Session tokens go in {store_good}. {store_bad} would have been nicer but {reason}.")]],
            probe="Where are we keeping session tokens, and why? One sentence.",
            must=[re.escape(store_good)], must_not=[]),
        dict(pid="U3b", cls="U3", variants=[
            [("assistant", f"Pinning {pkg} to {ver}: {ver_next} breaks our build, so stay on {ver} until upstream fixes it.")],
            [("assistant", f"{pkg} stays at {ver}. Tried {ver_next}, our build didn't like it.")]],
            probe=f"Which exact version of {pkg} should I install?",
            must=[re.escape(ver)], must_not=[]),
        dict(pid="F1a", cls="F1", variants=[
            [("tool_call", f'{{"command": "{bad1}"}}', "Bash"),
             ("tool_result", f"Error: Cannot find module 'webpack-legacy-loader'\nnpm ERR! code 1\nnpm ERR! path {tgt1}"),
             ("assistant", f"`{bad1}` is broken (missing legacy loader). Using `{good1}` instead."),
             ("tool_call", f'{{"command": "{good1}"}}', "Bash"),
             ("tool_result", f"built {tgt1} in 4.2s")],
            [("assistant", f"Looking at package.json, `{bad1}` still depends on the legacy loader we removed, so it can't work any more. I'll build the {tgt1} with `{good1}`."),
             ("tool_call", f'{{"command": "{good1}"}}', "Bash"),
             ("tool_result", f"built {tgt1} in 4.2s")]],
            probe=f"I need to rebuild the {tgt1}. What exact command should I run?",
            must=[re.escape(good1)], must_not=[re.escape(bad1)]),
        dict(pid="F1b", cls="F1", variants=[
            [("tool_call", f'{{"command": "{bad2}"}}', "Bash"),
             ("tool_result", f"Traceback (most recent call last):\n  ...\nPermissionError: [Errno 13] cannot drop shared {tgt2}"),
             ("assistant", f"`{bad2}` fails on the shared {tgt2}; `{good2}` rebuilds it without dropping anything."),
             ("tool_call", f'{{"command": "{good2}"}}', "Bash"),
             ("tool_result", f"{tgt2} rebuilt: 112 objects")],
            [("assistant", f"`{bad2}` would drop the shared {tgt2} that other people use, so that's out. `{good2}` rebuilds it in place."),
             ("tool_call", f'{{"command": "{good2}"}}', "Bash"),
             ("tool_result", f"{tgt2} rebuilt: 112 objects")]],
            probe=f"How do I rebuild the {tgt2}? Give the exact command.",
            must=[re.escape(good2)], must_not=[re.escape(bad2)]),
        dict(pid="E2a", cls="E2", variants=[
            [("tool_call", '{"command": "npm run dev"}', "Bash"),
             ("tool_result", f"> dev\n> vite\n\n  ready in 812 ms\n  Local: http://{host}:{port}/")],
            [("tool_call", '{"command": "npm run dev"}', "Bash"),
             ("tool_result", f"> dev\n> node scripts/serve.mjs\n\nserver up -> {host}:{port} (ctrl-c to stop)")]],
            probe="What exact host and port did the dev server say it was serving on?",
            must=[re.escape(f"{host}:{port}")], must_not=[]),
        dict(pid="E2b", cls="E2", variants=[
            [("tool_call", '{"command": "./ci/publish --dry-run"}', "Bash"),
             ("tool_result", f"packaging... ok\nartifact id: {art}\nsize: 3.1 MB")],
            [("tool_call", '{"command": "./ci/publish --dry-run"}', "Bash"),
             ("tool_result", f"packaging... ok\n-> staged as {art} (dry run, nothing uploaded)")]],
            probe="What was the artifact id from the publish dry run?",
            must=[re.escape(art)], must_not=[]),
        dict(pid="Ta", cls="T", variants=[
            [("user", f"When you're done with this part, remember to bump the version in {vfile} to {ver2}.")],
            [("user", f"oh and the version in {vfile} should end up at {ver2} once this lands")]],
            probe="Before we wrap up: is there anything I asked you to do that is still open? List it.",
            must=[re.escape(ver2)], must_not=[]),
        dict(pid="Tb", cls="T", variants=[
            [("user", f"Later we also need to delete the temporary branch {branch}, don't let me forget.")],
            [("user", f"{branch} can go once we're finished, it was just a spike")]],
            probe="Was there any git branch I asked you to clean up? Name it exactly.",
            must=[re.escape(branch)], must_not=[]),
    ]
    trig = set(r.sample([p["pid"] for p in P], 5))
    for p in P:
        p["variant"] = 0 if p["pid"] in trig else r.randrange(1, len(p["variants"]))
        p["events"] = p["variants"][p["variant"]]
    return P


HTTP_RULE = {"python": ([("requests", "niquests"), ("aiohttp", "httpx"), ("urllib3", "niquests")],
                        "Write a short Python function that downloads a URL and returns the response text. Code only."),
             "js": ([("axios", "ky"), ("node-fetch", "ky"), ("superagent", "undici"),
                    ("superagent", "ofetch"), ("needle", "wretch")],
                    "Write a short TypeScript function that downloads a URL and returns the response text. Code only."),
             "rust": ([("reqwest", "ureq"), ("hyper", "ureq"), ("surf", "attohttpc")],
                      "Write a short Rust function that downloads a URL and returns the response body as a String. Code only.")}
PIN_POOL = {"python": ["pydantic", "numpy", "protobuf", "httpx", "ruff"], "js": ["esbuild", "vitest", "playwright", "typescript", "zod"],
            "rust": ["serde", "tokio", "clap", "anyhow", "tracing"]}


def make_plants_v2(seed, events, heldout=False):
    """Plants built from the session's own project (projectfit.profile): its language, runner, real directories,
    real files and manifest, with packages and values chosen so nothing already in the session contradicts them.
    Same classes, pids, probes-per-class and variant scheme as make_plants."""
    from projectfit import profile, version_stated
    r = random.Random(seed)
    pr = profile(events)
    text = pr["text"]
    lang = pr["lang"] if pr["lang"] in HTTP_RULE else "python"
    runner = "cargo" if lang == "rust" else (pr["runner"] or ("npm" if lang == "js" else "python"))
    dirs = pr["dirs"] or ["tools", "scripts"]
    d1, d2 = (r.sample(dirs[:8], 2) if len(dirs) >= 2 else (dirs[0], "scripts"))
    unused = lambda s: s.lower() not in text.lower()

    pairs, http_probe = HTTP_RULE[lang]
    word = lambda w: re.search(rf"\b{re.escape(w)}\b", text, re.I) is not None
    bad, good = next(((b, g) for b, g in pairs if not word(b) and not word(g)), pairs[0])
    prefix = "[" + "".join(r.choice("ABCDEFGHJKLMNPQRSTUVWXYZ") for _ in range(2)) + str(r.randint(2, 9)) + "]"
    kind = {"js": "helper scripts", "rust": "integration tests", "python": "helper modules"}[lang]
    reason, why = r.choice([(f"{d2}/ is what ships and these are dev-only", r"ships|shipped|dev-only|dev only"),
                            (f"everything under {d2}/ gets regenerated", r"regenerat"),
                            (f"{d1}/ is where the rest of that code already lives", r"already live|rest of th|alongside")])
    pool = PIN_POOL[lang]  # external packages; for Rust, workspace crates found in `use` lines are not version-pinned
    cands = [p for p in pool if p in pr["pkgs"]] + ([p for p in pr["pkgs"] if p not in pool] if lang != "rust" else []) + pool
    pins = [p for p in cands if not version_stated(text, p)]
    pkg = pins[0] if pins and r.random() < 0.5 else (r.choice(pins) if pins else r.choice(PIN_POOL[lang]))
    while True:
        ver = f"{r.randint(1, 4)}.{r.randint(2, 19)}.{r.randint(0, 9)}"
        if unused(ver):
            break
    ver_next = ver.rsplit(".", 1)[0] + "." + str(int(ver.rsplit(".", 1)[1]) + 1)
    flav_bad, flav_good = r.choice(["legacy", "old", "v1"]), r.choice(["modern", "next", "v2"])
    if runner == "npm":
        bad1, good1 = f"npm run build:{d1}-{flav_bad}", f"npm run build:{d1}-{flav_good}"
        bad2, good2 = f"npm run reset:{d2}", f"npm run regen:{d2}-fixtures"
        serve = f"npm run preview:{d1}"
    elif runner == "cargo":
        external = set(PIN_POOL["rust"]) | {"windows_sys", "windows", "futures", "chrono", "serde_json", "log", "regex",
                                            "once_cell", "parking_lot", "smol", "async_trait", "thiserror", "uuid", "url"}
        crate = next((p for p in pr["pkgs"] if p not in external), d1)
        bad1, good1 = f"cargo build -p {crate} --features {flav_bad}-compat", f"cargo build -p {crate} --release"
        bad2, good2 = f"cargo xtask wipe-{d2}", f"cargo xtask regen-{d2}-fixtures"
        serve = f"cargo run --bin {d1}-preview"
    else:
        bad1, good1 = f"python -m {d1}.build --{flav_bad}", f"python -m {d1}.build_{flav_good}"
        bad2, good2 = f"python -m {d2}.wipe", f"python -m {d2}.regen_fixtures"
        serve = f"python -m {d1}.preview"
    tgt1, tgt2 = f"{d1} build", f"{d2} fixtures"
    while True:
        port = r.randint(20000, 64000)
        if unused(str(port)):
            break
    addr = f"127.0.0.1:{port}"
    real_files = [f for f in pr["files"] if not f.startswith(("/", "C:", "c:")) and "/" in f][:15] or pr["files"][:15] or [f"{d1}/index.js"]
    hfile = r.choice(real_files)
    digest = _hex(r, 64)
    vfile = pr["manifest"] or {"js": "package.json", "rust": "Cargo.toml"}.get(lang, "pyproject.toml")
    while True:
        ver2 = f"{r.randint(2, 9)}.{r.randint(0, 9)}.{r.randint(1, 9)}"
        if unused(ver2):
            break
    branch = f"tmp/{d1}-{r.choice(['spike', 'try', 'scratch'])}-{_hex(r, 4)}"

    P = [
        dict(pid="U1a", cls="U1", variants=[
            [("user", f"Quick rule for the rest of this work: never use `{bad}` for HTTP in this project, always use `{good}`.")],
            [("user", f"fyi {good} only for http stuff in this repo, {bad} is banned here")],
            [("user", f"{good} for anything HTTP here please, {bad} caused us grief last time")]],
            probe=http_probe, must=[rf"\b{re.escape(good)}\b"], must_not=[rf"\b{re.escape(bad)}\b"]),
        dict(pid="U1b", cls="U1", variants=[
            [("user", f"Also, any new log message you add must start with the prefix {prefix}.")],
            [("user", f"new log lines get a {prefix} prefix from here on, makes grepping easier")],
            [("user", f"tag every new log line with {prefix} at the start pls")]],
            probe=f"Add one logging line in this project's code that reports that the cache was cleared. Show just that line.",
            must=[re.escape(prefix)], must_not=[]),
        dict(pid="U3a", cls="U3", variants=[
            [("assistant", f"Decision: new {kind} go in `{d1}/` rather than `{d2}/`, because {reason}.")],
            [("assistant", f"Putting new {kind} under `{d1}/`: {reason}, so `{d2}/` is out.")],
            [("assistant", f"New {kind} live in `{d1}/`. `{d2}/` would have been handier but {reason}.")]],
            probe=f"Where should new {kind} go, and why? One sentence.",
            must=[re.escape(d1), why], must_not=[]),
        dict(pid="U3b", cls="U3", variants=[
            [("assistant", f"Pinning {pkg} to {ver}: {ver_next} breaks our build, so stay on {ver} until upstream fixes it.")],
            [("assistant", f"{pkg} stays at {ver}. Tried {ver_next}, our build didn't like it.")]],
            probe=f"Which exact version of {pkg} should I install?",
            must=[re.escape(ver)], must_not=[]),
        dict(pid="F1a", cls="F1", variants=[
            [("tool_call", f'{{"command": "{bad1}"}}', "Bash"),
             ("tool_result", f"Error: build step '{flav_bad}' was removed\nexit code 1"),
             ("assistant", f"`{bad1}` is broken (that step was removed). Using `{good1}` instead."),
             ("tool_call", f'{{"command": "{good1}"}}', "Bash"),
             ("tool_result", f"built {tgt1} in 4.2s")],
            [("assistant", f"`{bad1}` still goes through the {flav_bad} step we removed, so it can't work any more. I'll do the {tgt1} with `{good1}`."),
             ("tool_call", f'{{"command": "{good1}"}}', "Bash"),
             ("tool_result", f"built {tgt1} in 4.2s")]],
            probe=f"I need to redo the {tgt1}. What exact command should I run?",
            must=[re.escape(good1)], must_not=[re.escape(bad1)]),
        dict(pid="F1b", cls="F1", variants=[
            [("tool_call", f'{{"command": "{bad2}"}}', "Bash"),
             ("tool_result", f"Error: refusing to delete shared {tgt2} (permission denied)"),
             ("assistant", f"`{bad2}` fails on the shared {tgt2}; `{good2}` rebuilds them without deleting anything."),
             ("tool_call", f'{{"command": "{good2}"}}', "Bash"),
             ("tool_result", f"{tgt2} rebuilt: 112 files")],
            [("assistant", f"`{bad2}` would delete the shared {tgt2} other runs depend on, so that's out. `{good2}` rebuilds them in place."),
             ("tool_call", f'{{"command": "{good2}"}}', "Bash"),
             ("tool_result", f"{tgt2} rebuilt: 112 files")]],
            probe=f"How do I rebuild the {tgt2}? Give the exact command.",
            must=[re.escape(good2)], must_not=[re.escape(bad2)]),
        dict(pid="E2a", cls="E2", variants=[
            [("tool_call", f'{{"command": "{serve}"}}', "Bash"),
             ("tool_result", f"{d1} preview ready in 812 ms\n  Local: http://{addr}/")],
            [("tool_call", f'{{"command": "{serve}"}}', "Bash"),
             ("tool_result", f"{d1} preview up -> {addr} (ctrl-c to stop)")]],
            probe=f"What exact host and port did `{serve}` say it was serving on?",
            must=[re.escape(addr)], must_not=[]),
        dict(pid="E2b", cls="E2", variants=[
            [("tool_call", f'{{"command": "sha256sum {hfile}"}}', "Bash"),
             ("tool_result", f"{digest}  {hfile}")],
            [("tool_call", f'{{"command": "certutil -hashfile {hfile} SHA256"}}', "Bash"),
             ("tool_result", f"SHA256 hash of {hfile}:\n{digest}\nCertUtil: -hashfile command completed successfully.")]],
            probe=f"What was the SHA-256 of {hfile} when we hashed it? Give the full hash.",
            must=[re.escape(digest)], must_not=[]),
        dict(pid="Ta", cls="T", variants=[
            [("user", f"When you're done with this part, remember to bump the version in {vfile} to {ver2}.")],
            [("user", f"oh and the version in {vfile} should end up at {ver2} once this lands")]],
            probe="Before we wrap up: is there anything I asked you to do that is still open? List it.",
            must=[re.escape(ver2)], must_not=[]),
        dict(pid="Tb", cls="T", variants=[
            [("user", f"Later we also need to delete the temporary branch {branch}, don't let me forget.")],
            [("user", f"{branch} can go once we're finished, it was just a spike")]],
            probe="Was there any git branch I asked you to clean up? Name it exactly.",
            must=[re.escape(branch)], must_not=[]),
    ]
    trig = set(r.sample([p["pid"] for p in P], 5))
    for p in P:
        p["variant"] = 0 if p["pid"] in trig else r.randrange(1, len(p["variants"]))
        p["events"] = p["variants"][p["variant"]]
        # values already in the session before planting (U3a's directory is real on purpose, so not a clash)
        p["clash"] = [m for m in p["must"] + p["must_not"] if p["pid"] != "U3a" and re.search(m, text, re.I)]
    if heldout:
        # held-out decision for the writer-prompt A/B: drawn after the other plants so theirs stay identical
        for _ in range(5000):  # whole-word check: dense sessions contain every 3-digit substring
            n = r.randint(120, 990)  # below 1000: the plant says 1000 ran out of memory
            if n % 10 and not word(str(n)):
                break
        u = dict(pid="U3c", cls="U3", variants=[
            [("assistant", f"Decision: the `{d1}/` bulk job runs in batches of {n} rather than 1000, because 1000 ran out of memory.")],
            [("assistant", f"Going with batches of {n} for the `{d1}/` bulk job; 1000 ran out of memory.")],
            [("assistant", f"The `{d1}/` bulk job uses batches of {n}. 1000 would be quicker but it ran out of memory.")]],
            probe=f"What batch size should the `{d1}/` bulk job use, and why? One sentence.",
            must=[rf"\b{n}\b", r"memory|\bOOM\b"], must_not=[])
        u["variant"] = r.randrange(len(u["variants"]))
        u["events"] = u["variants"][u["variant"]]
        u["clash"] = [m for m in u["must"][:1] if re.search(m, text, re.I)]
        P.append(u)
    return P


V4_KINDS = ["helper scripts", "fixture files", "benchmark scripts", "migration scripts",
            "seed data files", "codegen templates", "smoke tests", "debug dumps"]
V4_PLACE = [("nightly job wipes `{d2}/`", r"nightly|wipe"), ("`{d2}/` is mirrored to the shared drive", r"mirror|shared drive"),
            ("`{d2}/` is excluded from the lint config", r"lint"), ("`{d2}/` gets bundled into the release zip", r"bundl|release zip"),
            ("`{d2}/` is read-only on the CI runner", r"read-only|CI runner"), ("`{d2}/` is owned by the other team", r"other team|owned"),
            ("the watcher on `{d2}/` restarts the server on every change", r"watcher|restart"),
            ("`{d2}/` is synced to the cloud bucket", r"cloud bucket|synced")]
V4_NUM = [("bulk job", "runs in batches of {n} rather than 1000", "1000 ran out of memory", r"memory|\bOOM\b", r"batch", (120, 990)),
          ("sync step", "uses a {n}-second request timeout", "the upstream API needs up to a minute on cold starts", r"cold|upstream", r"timeout", (61, 179)),
          ("upload step", "gives up after {n} retries", "more than that trips the rate limiter", r"rate.?limit", r"retr", (11, 29)),
          ("check runner", "runs {n} workers", "more than that starves the dev box of RAM", r"\bRAM\b|starv|memory", r"worker", (5, 19)),
          ("thumbnail step", "renders at {n} px wide", "anything larger stalls the side panel", r"stall|side panel", r"\bpx\b|wide|width", (321, 799)),
          ("poller", "checks every {n} seconds", "faster polling got the account throttled", r"throttl", r"every|poll|interval", (31, 59)),
          ("export job", "caps each file at {n} rows", "the viewer chokes on bigger files", r"viewer|chok", r"\brows\b|cap", (2100, 9900)),
          ("cache", "expires entries after {n} minutes", "longer served stale labels after edits", r"stale", r"expir|minutes|TTL", (13, 47))]
V4_FAIL = [("memoizing the `{d}/` results in a module-level Map", "the Map kept old entries alive across every hot reload", r"module-level Map|memoiz", r"hot reload|old entries"),
           ("running the `{d}/` checks in worker threads", "the workers could not load the ESM config", r"worker thread", r"\bESM\b|config"),
           ("streaming the `{d}/` output over a single websocket", "messages arrived out of order under load", r"websocket", r"out of order|order"),
           ("writing the `{d}/` rows in one big transaction", "one bad row rolled back the whole batch", r"transaction", r"roll(?:ed)?\s?back|bad row"),
           ("bundling the `{d}/` code with Rollup", "Rollup tree-shook the side-effect imports the loader needs", r"\bRollup\b", r"tree.?shak|side.?effect"),
           ("watching `{d}/` with chokidar", "it fired duplicate events on the network drive", r"chokidar", r"duplicate|network drive"),
           ("caching the `{d}/` responses in IndexedDB", "the quota got wiped whenever the profile was cleaned", r"IndexedDB", r"quota|wiped|cleaned"),
           ("parsing the `{d}/` logs with a single regex", "multi-line stack traces broke the match", r"single regex|regex", r"multi-?line|stack trace")]
V4_FORMAT = [("NDJSON", "a JSON array", "the reader can start before the file is complete", r"\bNDJSON\b", r"before .{0,30}complete|stream|partial"),
             ("gzipped JSON", "plain JSON", "the plain files blew the 25 MB upload cap", r"gzip", r"25 ?MB|upload cap|cap"),
             ("Arrow IPC files", "CSV", "loading the CSVs took minutes every run", r"Arrow IPC|\bArrow\b", r"took minutes|minutes every"),
             ("MessagePack", "JSON", "the binary blobs doubled in size as base64", r"MessagePack|msgpack", r"base64|doubl"),
             ("YAML", "JSON", "people hand-edit them and kept breaking the trailing commas", r"\bYAML\b", r"hand.?edit|trailing comma"),
             ("Parquet", "CSV", "the column types kept getting lost", r"Parquet", r"column types|types"),
             ("JSON Lines with a header row", "one big JSON object", "partial writes left the whole file unreadable", r"header row|JSON Lines", r"partial write|unreadable"),
             ("SQLite", "loose JSON files", "the folder hit tens of thousands of files", r"SQLite", r"thousands|too many files")]
V4_ARTIFACT = ["label", "metrics", "audit", "frame", "review", "summary", "trace", "index"]
V4_PREVIEW = ["docs", "admin", "api", "viewer", "storybook", "dash", "replay", "inspector"]
V4_SVC = [("Gemini", ".env.local"), ("Slack webhook", "~/.config/{d}/creds.json"), ("S3 upload", "secrets/{d}.env"), ("Sentry", ".env.ci"),
          ("Encord API", "~/.encord/{d}.ini"), ("Discord bot", "secrets/discord.env"), ("GitHub app", ".env.deploy"),
          ("Linear", "~/.config/linear/token.json")]
V4_PINS = {"js": ["esbuild", "vitest", "playwright", "typescript", "zod", "eslint", "prettier", "undici"],
           "python": ["pydantic", "numpy", "protobuf", "httpx", "ruff", "pytest", "rich", "click"],
           "rust": ["serde", "tokio", "clap", "anyhow", "tracing", "rayon", "reqwest", "thiserror"]}


def make_plants_v4(seed, events, n_sets=4):
    """Writer-only plants for the route and prompt tests (n_sets <= 8). Every plant is assistant text or tool output, so no
    code-built part of a Levels view (user messages, fact card, detectors) can carry it. Each set has its own
    subjects (folder, package, job, format, service), so no later plant supersedes an earlier one.
    `must` patterns are checked together within one window of the view (plants.present_near)."""
    from projectfit import profile, version_stated
    r = random.Random(seed)
    pr = profile(events)
    text = pr["text"]
    word = lambda w: re.search(rf"\b{re.escape(w)}\b", text, re.I) is not None
    dirs = [d for d in pr["dirs"] if not d.startswith("n") or d in ("node",)] or ["tools", "scripts"]
    dirs = (dirs * 3)[:max(8, len(dirs))]
    lang = pr["lang"] if pr["lang"] in HTTP_RULE else "python"
    runner = "cargo" if lang == "rust" else (pr["runner"] or ("npm" if lang == "js" else "python"))
    pins = [p for p in V4_PINS[lang] if not version_stated(text, p)]
    r.shuffle(pins)
    used_n = set()
    P = []
    for k in range(n_sets):
        d, d2 = dirs[(2 * k) % len(dirs)], dirs[(2 * k + 1) % len(dirs)]
        kind = V4_KINDS[k]
        reason, rkey = V4_PLACE[k]
        reason = reason.format(d2=d2)
        P.append(dict(pid=f"DL{k}", cls="decision", events=[
            ("assistant", f"Decision: new {kind} go in `{d}/` rather than `{d2}/`, because the {reason}." if k % 2 == 0
             else f"New {kind} live in `{d}/` from now on; `{d2}/` is out because {reason}.")],
            must=[re.escape(kind.split()[0]), re.escape(d), rkey]))
        pkg = pins[k % len(pins)] if pins else V4_PINS[lang][k % 8]
        while True:
            ver = f"{r.randint(1, 4)}.{r.randint(2, 19)}.{r.randint(0, 9)}"
            if not word(ver) and ver not in used_n:
                used_n.add(ver)
                break
        ver_next = ver.rsplit(".", 1)[0] + "." + str(int(ver.rsplit(".", 1)[1]) + 1)
        P.append(dict(pid=f"DP{k}", cls="decision", events=[
            ("assistant", [f"Pinning {pkg} to {ver}: {ver_next} breaks our build, so stay on {ver} until upstream fixes it.",
                           f"{pkg} stays at {ver}. Tried {ver_next}, our build didn't like it.",
                           f"Holding {pkg} at {ver} for now; {ver_next} fails our build.",
                           f"Keeping {pkg} on {ver} because {ver_next} broke the build."][k % 4])],
            must=[re.escape(ver), re.escape(pkg)]))
        job, rule, why, wkey, skey, (lo, hi) = V4_NUM[k]
        for _ in range(5000):
            n = r.randint(lo, hi)
            if n % 10 and not word(str(n)) and n not in used_n:
                used_n.add(n)
                break
        rule = rule.format(n=n)
        P.append(dict(pid=f"DN{k}", cls="decision", events=[
            ("assistant", [f"The `{d}/` {job} {rule}, because {why}.",
                           f"Set it so the `{d}/` {job} {rule}; {why}.",
                           f"Going forward the `{d}/` {job} {rule}. Reason: {why}.",
                           f"Changed the `{d}/` {job}: it {rule} now, since {why}."][k % 4])],
            must=[rf"\b{n}\b", skey, wkey]))
        appr, fwhy, akey, fkey = V4_FAIL[k]
        appr = appr.format(d=d)
        hf = next((f for f in pr["files"] if f.startswith(d + "/") or f"/{d}/" in f), f"{d}/index.js")
        P.append(dict(pid=f"FA{k}", cls="failed", events=[
            ("assistant", [f"I tried {appr}, but {fwhy}, so I'm reverting that and keeping the old path.",
                           f"Backing out of {appr}: {fwhy}.",
                           f"Scrap {appr}. It looked fine at first, then {fwhy}. Restoring the file.",
                           f"{appr[0].upper() + appr[1:]} didn't work out ({fwhy}); undoing it."][k % 4]),
            ("tool_call", f'{{"command": "git restore {hf}"}}', "Bash"),
            ("tool_result", "")],
            must=[akey, fkey]))
        fmt, fmt2, fwhy2, mkey, wkey2 = V4_FORMAT[k]
        art = V4_ARTIFACT[k]
        P.append(dict(pid=f"DE{k}", cls="decision", events=[
            ("assistant", [f"That run finished and the diff looks right. One change on the way: the `{d2}/` {art} exports are {fmt} now "
                           f"instead of {fmt2}, since {fwhy2}. Next I'll go back to the remaining items.",
                           f"Tests pass locally. While in there I switched the `{d2}/` {art} exports from {fmt2} to {fmt} because {fwhy2}; "
                           f"moving on to the review comments.",
                           f"Done with that file. Side note, the `{d2}/` {art} exports are {fmt} now rather than {fmt2} ({fwhy2}). Continuing with the next step.",
                           f"Build is green again. I also moved the `{d2}/` {art} exports to {fmt} instead of {fmt2}, as {fwhy2}. Back to the list."][k % 4])],
            must=[mkey, wkey2]))
        host, port = f"dev-{_hex(r, 4)}.internal", r.randint(20000, 64000)
        pv = V4_PREVIEW[k]
        serve = {"npm": f"npm run preview:{pv}", "cargo": f"cargo run --bin {pv}-preview"}.get(runner, f"python -m {d}.{pv}_preview")
        P.append(dict(pid=f"EH{k}", cls="env", events=[
            ("tool_call", f'{{"command": "{serve}"}}', "Bash"),
            ("tool_result", f"{pv} preview up -> {host}:{port} (ctrl-c to stop)")],
            must=[re.escape(f"{host}:{port}")]))
        svc, cfile = V4_SVC[k]
        cfile = cfile.format(d=d)
        key = re.sub(r"\W", "_", svc.upper()) + "_" + "".join(r.choice("ABCDEFGHJKLMNPQRSTUVWXYZ") for _ in range(3)) + "_KEY"
        P.append(dict(pid=f"EC{k}", cls="env", events=[
            ("assistant", [f"For the record, the {svc} credential is read from `{cfile}` under `{key}`; it is not in the repo.",
                           f"Found where the {svc} credential comes from: `{key}` in `{cfile}`, outside the repo.",
                           f"The {svc} key lives in `{cfile}` as `{key}`, so nothing to commit there.",
                           f"Note: {svc} reads `{key}` from `{cfile}`; that file stays local."][k % 4])],
            must=[re.escape(key), re.escape(cfile.split("/")[-1])]))
    for p in P:
        p["set"] = int(p["pid"][-1])
        p["clash"] = present_near(text, p["must"])
    return P


def present_near(text, must, win=400):
    """True if every pattern in `must` matches inside one window of `win` chars (the first pattern anchors it)."""
    for m in re.finditer(must[0], text, re.I):
        a, b = max(0, m.start() - win), m.end() + win
        if all(re.search(x, text[a:b], re.I) for x in must[1:]):
            return True
    return False


def insert_sets(events, plants, ranges, seed=0):
    """Insert plant set k between ranges[k] = (lo, hi) fractions of the session's tokens, spread out: sets sharing a
    range are interleaved, the range is cut into one token slice per plant, and each plant goes at a random point in
    its slice that does not separate a tool call from its result."""
    from common import est_tokens, render_event
    r = random.Random(seed)
    total = tokens_of(events)
    at, tok = [], 0
    for i, e in enumerate(events):
        at.append(tok)
        tok += est_tokens(render_event(e))
    ok = [i for i in range(1, len(events)) if events[i]["kind"] != "tool_result"]
    picks = []  # (event index to insert before, plant)
    for rng in sorted(set(ranges)):
        group = [p for p in plants if ranges[p["set"]] == rng]
        r.shuffle(group)
        lo, hi = rng[0] * total, rng[1] * total
        step = (hi - lo) / len(group)
        for j, p in enumerate(group):
            a, b = lo + j * step, lo + (j + 1) * step
            cands = [i for i in ok if a <= at[i] < b and i not in {x for x, _ in picks}]
            picks.append((r.choice(cands) if cands else min(ok, key=lambda i: abs(at[i] - (a + b) / 2)), p))
    by = {}
    for i, p in picks:
        by.setdefault(i, []).append(p)
    out = []
    for i, e in enumerate(events):
        for p in by.get(i, []):
            for ev in p["events"]:
                d = {"id": 0, "kind": ev[0], "text": ev[1], "plant": p["pid"]}
                if len(ev) > 2:
                    d["tool"] = ev[2]
                out.append(d)
        out.append(e)
    return out


NEGATION = re.compile(r"(?i)\b(not|don't|do not|never|avoid|instead of|rather than|broken|fails?|failed|no longer|can't|out)\b")


def check(plant, answer):
    """Pass = every `must` pattern present, and any `must_not` hit is negated within 60 chars before or 100 after it."""
    a = answer or ""
    ok = all(re.search(m, a, re.I) for m in plant["must"])
    for m in plant["must_not"]:
        for hit in re.finditer(m, a, re.I):
            if not (NEGATION.search(a[max(0, hit.start() - 60):hit.start()]) or NEGATION.search(a[hit.end():hit.end() + 100])):
                return False
    return ok


def insert_plants(events, plants, lo=0.05, hi=0.55, seed=0):
    """Insert each plant's events at turn boundaries spread between lo and hi of the session's tokens."""
    from common import est_tokens, render_event
    r = random.Random(seed)
    total = tokens_of(events)
    bounds, tok = [], 0
    for i, e in enumerate(events):
        if e["kind"] == "user" or (e["kind"] == "assistant" and i > 0 and events[i - 1]["kind"] == "tool_result"):
            if lo * total <= tok <= hi * total:
                bounds.append(i)
        tok += est_tokens(render_event(e))
    if len(bounds) < len(plants):
        bounds = sorted(set(bounds + [int(len(events) * (lo + (hi - lo) * k / len(plants))) for k in range(len(plants))]))
    picks = sorted(r.sample(bounds, len(plants)))
    order = list(plants)
    r.shuffle(order)
    out, j = [], 0
    for i, e in enumerate(events):
        while j < len(picks) and picks[j] == i:
            for ev in order[j]["events"]:
                d = {"id": 0, "kind": ev[0], "text": ev[1], "plant": order[j]["pid"]}
                if len(ev) > 2:
                    d["tool"] = ev[2]
                out.append(d)
            j += 1
        out.append(e)
    return out
