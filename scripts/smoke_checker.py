#!/usr/bin/env python3
"""Repository and environment smoke checker CLI utility."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

CRITICAL_REPO_PATHS = ("Cargo.toml", "AGENTS.md", "GLOSSARY.md")


def get_env_info() -> dict[str, Any]:
    """Inspect and return Python runtime environment information."""
    return {
        "version": sys.version.split()[0],
        "python_version": sys.version,
        "platform": sys.platform,
        "executable": sys.executable,
    }


def check_repo_paths(base_dir: Path | str | None = None) -> dict[str, bool]:
    """Check existence of critical repository root files."""
    if base_dir is None:
        env_base = os.environ.get("SMOKE_CHECKER_BASE_DIR")
        if env_base:
            base_path = Path(env_base)
        else:
            base_path = Path(__file__).resolve().parent.parent
    else:
        base_path = Path(base_dir)

    return {
        filename: (base_path / filename).exists()
        for filename in CRITICAL_REPO_PATHS
    }


def check_git_status(repo_dir: Path | str | None = None) -> dict[str, Any]:
    """Inspect git repository status using standard subprocess calls."""
    if repo_dir is None:
        target_dir = Path(__file__).resolve().parent.parent
    else:
        target_dir = Path(repo_dir)

    status: dict[str, Any] = {
        "is_git_repo": False,
        "branch": "unknown",
        "commit": "unknown",
        "is_clean": False,
    }

    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--is-inside-work-tree"],
            cwd=target_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0 or proc.stdout.strip() != "true":
            return status

        status["is_git_repo"] = True

        # Current branch name
        branch_proc = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=target_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if branch_proc.returncode == 0:
            status["branch"] = branch_proc.stdout.strip()

        # Short commit hash
        commit_proc = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=target_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if commit_proc.returncode == 0:
            status["commit"] = commit_proc.stdout.strip()

        # Clean status check
        status_proc = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=target_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        if status_proc.returncode == 0:
            status["is_clean"] = len(status_proc.stdout.strip()) == 0
    except (FileNotFoundError, PermissionError):
        pass

    return status


def main(argv: list[str] | None = None) -> int:
    """Run CLI smoke checker."""
    parser = argparse.ArgumentParser(
        description="Repository and Environment Smoke Checker"
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output health report formatted as JSON",
    )
    parser.add_argument(
        "--check-paths",
        action="store_true",
        help="Exit with non-zero status if critical paths are missing",
    )
    parser.add_argument(
        "--base-dir",
        type=Path,
        default=None,
        help=argparse.SUPPRESS,
    )
    args = parser.parse_args(argv)

    env_info = get_env_info()
    paths_info = check_repo_paths(base_dir=args.base_dir)
    git_info = check_git_status(repo_dir=args.base_dir)

    all_paths_ok = all(paths_info.values())

    if args.json:
        report = {
            "environment": env_info,
            "paths": paths_info,
            "git": git_info,
        }
        print(json.dumps(report, indent=2))
    else:
        print("=== Smoke Check Report ===")
        print("Environment:")
        print(f"  Python Version: {env_info.get('version', 'unknown')}")
        print(f"  Platform: {env_info.get('platform', 'unknown')}")
        print(f"  Executable: {env_info.get('executable', 'unknown')}")
        print("Repository Paths:")
        for path_name, exists in paths_info.items():
            status_str = "OK" if exists else "MISSING"
            print(f"  {path_name}: {status_str}")
        print("Git Status:")
        print(f"  Is Git Repo: {git_info.get('is_git_repo')}")
        print(f"  Branch: {git_info.get('branch')}")
        print(f"  Commit: {git_info.get('commit')}")
        print(f"  Clean: {git_info.get('is_clean')}")

    if args.check_paths and not all_paths_ok:
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
