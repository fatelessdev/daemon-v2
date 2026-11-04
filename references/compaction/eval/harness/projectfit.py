"""Project profile of a session, by code only: stack, real packages, directories, files, manifest, runner.

Plants v2 (plants.make_plants_v2) build their facts from this so they fit the project they are planted in.
"""
import collections
import re

EXT_LANG = {".py": "python", ".ts": "js", ".tsx": "js", ".js": "js", ".mjs": "js", ".jsx": "js",
            ".rs": "rust", ".go": "go", ".cs": "csharp", ".swift": "swift", ".kt": "kotlin"}
MANIFEST = {"python": ["pyproject.toml", "requirements.txt"], "js": ["package.json"], "rust": ["Cargo.toml"],
            "go": ["go.mod"], "csharp": [".csproj"], "swift": ["Package.swift"], "kotlin": ["build.gradle.kts"]}

PATH_RE = re.compile(r"(?:[A-Za-z]:)?(?:[\\/]?[\w.\-]+[\\/])+[\w.\-]+\.[A-Za-z0-9]{1,5}\b")
PKG_RES = {
    "python": [re.compile(r"(?m)^\s*(?:from|import)\s+([a-z][a-z0-9_]{2,})"), re.compile(r"pip3? install\s+(?:-U\s+)?([a-z][a-z0-9_\-]{2,})")],
    "js": [re.compile(r"""(?:from|require\()\s*['"]((?:@[\w\-]+/)?[a-z][\w\-.]{1,})['"]"""), re.compile(r"(?:npm|pnpm|yarn|bun) (?:install|add|i)\s+(?:-D\s+)?((?:@[\w\-]+/)?[a-z][\w\-.]{1,})")],
    "rust": [re.compile(r"(?m)^\s*use\s+([a-z][a-z0-9_]{2,})::"), re.compile(r"cargo add\s+([a-z][\w\-]{2,})")],
    "go": [re.compile(r'"((?:github\.com|golang\.org)/[\w\-./]+)"')],
}
STDLIB = set("""os sys re json time math random typing pathlib subprocess collections itertools functools logging
argparse dataclasses datetime glob shutil io abc enum copy hashlib base64 tempfile threading asyncio unittest csv
string textwrap struct traceback inspect contextlib urllib http socket uuid pprint queue signal platform zipfile
warnings weakref operator decimal fractions statistics heapq bisect array codecs html xml email sqlite3 gzip
std core alloc self super crate fs path child_process util events stream crypto url react node""".split())
VERSION_NEAR = r"\s*(?:==|>=|<=|~=|@|\^|~|=|\s+v?)\s*v?\d+\.\d+"


def _norm(p):
    return p.replace("\\", "/")


def profile(events):
    text = "\n".join(e["text"] for e in events)
    paths = [_norm(m.group(0)) for m in PATH_RE.finditer(text)]
    exts = collections.Counter(EXT_LANG.get("." + p.rsplit(".", 1)[-1].lower()) for p in paths)
    exts.pop(None, None)
    lang = exts.most_common(1)[0][0] if exts else None
    # directories one level above files, relative-looking (drop drive/home prefixes)
    dirs = collections.Counter()
    for p in paths:
        parts = [x for x in p.split("/") if x and ":" not in x]
        for skip in ("Users", "home", "AppData", "node_modules", ".git", "site-packages", "Temp", "tmp"):
            if skip in parts:
                parts = parts[parts.index(skip) + 1:] if skip in ("Users", "home") else []
        if skip in ("Users", "home") and parts:
            parts = parts[1:]  # drop user name
        if len(parts) >= 2:
            dirs[parts[-2]] += 1
    dirs = [d for d, n in dirs.most_common(30) if n >= 2 and not d.startswith(".") and d.lower() not in ("dashi", "documents", "src") and len(d) > 2]
    files = collections.Counter(p for p in paths if "node_modules" not in p and "site-packages" not in p)
    pkgs = collections.Counter()
    for rx in PKG_RES.get(lang, []):
        for m in rx.finditer(text):
            name = m.group(1).split(".")[0] if lang == "python" else m.group(1)
            if name not in STDLIB and not name.startswith((".", "_")):
                pkgs[name] += 1
    manifest = next((mf for mf in MANIFEST.get(lang, []) if mf in text), None)
    runner = None
    if re.search(r"\bnpm run \w", text):
        runner = "npm"
    elif re.search(r"\bcargo (build|run|test)\b", text):
        runner = "cargo"
    elif re.search(r"\b(python3?|py|uv run) -m \w", text) or lang == "python":
        runner = "python"
    return {"lang": lang, "langs": dict(exts.most_common(5)), "dirs": dirs[:12],
            "files": [f for f, _ in files.most_common(40)], "pkgs": [p for p, n in pkgs.most_common(20) if n >= 2],
            "manifest": manifest, "runner": runner, "text": text}


def version_stated(text, pkg):
    """True if the session already pins or names a version for pkg (a planted pin would then clash)."""
    return re.search(re.escape(pkg) + VERSION_NEAR, text, re.I) is not None
