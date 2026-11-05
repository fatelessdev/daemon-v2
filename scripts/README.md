# Scripts

This directory contains development, diagnostic, and automation scripts for the repository.

## Smoke Checker (`smoke_checker.py`)

`scripts/smoke_checker.py` is a repository and environment health checker utility. It inspects:
- **Environment**: Python runtime version, platform, and executable path.
- **Repository Paths**: Existence of critical repository root files (`Cargo.toml`, `AGENTS.md`, `GLOSSARY.md`).
- **Git Status**: Git repository detection, current branch, commit hash, and working tree cleanliness.

### Usage Instructions

- **Default execution** (human-readable text report):
  ```bash
  python scripts/smoke_checker.py
  ```

- **JSON output** (structured health report for automation or piping):
  ```bash
  python scripts/smoke_checker.py --json
  ```

- **Path integrity check** (exits with non-zero status code if critical repository files are missing):
  ```bash
  python scripts/smoke_checker.py --check-paths
  ```

You can combine flags, such as generating JSON output with a non-zero exit code on failure:
```bash
python scripts/smoke_checker.py --json --check-paths
```

### Environment Variables

- `SMOKE_CHECKER_BASE_DIR`: Optional override for the repository root directory. If not set, the utility defaults to the repository root relative to the script location.

### Testing Instructions

Run the pytest suite to verify `smoke_checker.py`:

```bash
python -m pytest scripts/tests/test_smoke_checker.py -v
```
