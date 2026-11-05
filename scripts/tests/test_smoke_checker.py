import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

# Ensure repo root is on sys.path
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import smoke_checker

SCRIPT_PATH = REPO_ROOT / "scripts" / "smoke_checker.py"


# ---------------------------------------------------------------------------
# Unit tests: get_env_info
# ---------------------------------------------------------------------------

def test_get_env_info_structure():
    """Verify get_env_info returns expected dictionary structure and keys."""
    info = smoke_checker.get_env_info()
    assert isinstance(info, dict)
    assert "version" in info
    assert "python_version" in info
    assert "platform" in info
    assert "executable" in info


def test_get_env_info_values():
    """Verify get_env_info values match the running Python runtime."""
    info = smoke_checker.get_env_info()
    assert info["version"] == sys.version.split()[0]
    assert info["python_version"] == sys.version
    assert info["platform"] == sys.platform
    assert info["executable"] == sys.executable


# ---------------------------------------------------------------------------
# Unit tests: check_repo_paths
# ---------------------------------------------------------------------------

def test_check_repo_paths_default():
    """Verify check_repo_paths checks all critical files in repository root."""
    paths = smoke_checker.check_repo_paths()
    assert isinstance(paths, dict)
    for filename in smoke_checker.CRITICAL_REPO_PATHS:
        assert filename in paths
        assert isinstance(paths[filename], bool)
        assert paths[filename] is True, f"Expected {filename} to exist in repo root"


def test_check_repo_paths_empty_dir(tmp_path):
    """Verify check_repo_paths reports all False for empty directory."""
    paths = smoke_checker.check_repo_paths(base_dir=tmp_path)
    for filename in smoke_checker.CRITICAL_REPO_PATHS:
        assert paths[filename] is False


def test_check_repo_paths_partial_dir(tmp_path):
    """Verify check_repo_paths correctly flags partial presence of files."""
    (tmp_path / "Cargo.toml").write_text("[package]\nname = 'test'")
    paths = smoke_checker.check_repo_paths(base_dir=tmp_path)
    assert paths["Cargo.toml"] is True
    assert paths["AGENTS.md"] is False
    assert paths["GLOSSARY.md"] is False


def test_check_repo_paths_all_exist_custom_dir(tmp_path):
    """Verify check_repo_paths reports all True when all critical files exist."""
    for filename in smoke_checker.CRITICAL_REPO_PATHS:
        (tmp_path / filename).write_text("test")
    paths = smoke_checker.check_repo_paths(base_dir=tmp_path)
    for filename in smoke_checker.CRITICAL_REPO_PATHS:
        assert paths[filename] is True


def test_check_repo_paths_env_var_override(tmp_path, monkeypatch):
    """Verify SMOKE_CHECKER_BASE_DIR env var configures base directory."""
    monkeypatch.setenv("SMOKE_CHECKER_BASE_DIR", str(tmp_path))
    paths = smoke_checker.check_repo_paths(base_dir=None)
    assert paths["Cargo.toml"] is False


# ---------------------------------------------------------------------------
# Unit tests: check_git_status
# ---------------------------------------------------------------------------

def test_check_git_status_repo_root():
    """Verify check_git_status returns valid git metadata for current repository."""
    status = smoke_checker.check_git_status()
    assert isinstance(status, dict)
    assert status["is_git_repo"] is True
    assert isinstance(status["branch"], str)
    assert status["branch"] != "unknown"
    assert isinstance(status["commit"], str)
    assert len(status["commit"]) > 0
    assert isinstance(status["is_clean"], bool)


def test_check_git_status_non_git_dir(tmp_path):
    """Verify check_git_status handles non-git directory gracefully."""
    status = smoke_checker.check_git_status(repo_dir=tmp_path)
    assert isinstance(status, dict)
    assert status["is_git_repo"] is False
    assert status["branch"] == "unknown"
    assert status["commit"] == "unknown"
    assert status["is_clean"] is False


def test_check_git_status_subprocess_error(monkeypatch):
    """Verify check_git_status handles missing git executable or execution errors."""
    def fake_run(*args, **kwargs):
        raise FileNotFoundError("git not found")

    monkeypatch.setattr(subprocess, "run", fake_run)
    status = smoke_checker.check_git_status()
    assert status["is_git_repo"] is False
    assert status["branch"] == "unknown"


# ---------------------------------------------------------------------------
# Unit tests: main() function and CLI options
# ---------------------------------------------------------------------------

def test_main_default_human_readable(capsys):
    """Verify main() with no arguments prints summary report and returns 0."""
    exit_code = smoke_checker.main([])
    assert exit_code == 0
    captured = capsys.readouterr()
    assert "=== Smoke Check Report ===" in captured.out
    assert "Python Version:" in captured.out
    assert "Repository Paths:" in captured.out
    assert "Cargo.toml: OK" in captured.out
    assert "Git Status:" in captured.out


def test_main_json_flag(capsys):
    """Verify main(['--json']) outputs valid JSON with environment, paths, git keys."""
    exit_code = smoke_checker.main(["--json"])
    assert exit_code == 0
    captured = capsys.readouterr()
    data = json.loads(captured.out)
    assert "environment" in data
    assert "paths" in data
    assert "git" in data
    assert data["paths"]["Cargo.toml"] is True


def test_main_check_paths_success():
    """Verify main(['--check-paths']) returns 0 when all paths exist."""
    exit_code = smoke_checker.main(["--check-paths"])
    assert exit_code == 0


def test_main_check_paths_failure(monkeypatch):
    """Verify main(['--check-paths']) returns 1 when any critical path is missing."""
    monkeypatch.setattr(
        smoke_checker,
        "check_repo_paths",
        lambda base_dir=None: {"Cargo.toml": False, "AGENTS.md": True, "GLOSSARY.md": True},
    )
    exit_code = smoke_checker.main(["--check-paths"])
    assert exit_code == 1


def test_main_without_check_paths_returns_zero_even_when_missing(monkeypatch, capsys):
    """Verify default main() returns 0 even if files are missing (non-gating report)."""
    monkeypatch.setattr(
        smoke_checker,
        "check_repo_paths",
        lambda base_dir=None: {"Cargo.toml": False, "AGENTS.md": True, "GLOSSARY.md": True},
    )
    exit_code = smoke_checker.main([])
    assert exit_code == 0
    captured = capsys.readouterr()
    assert "Cargo.toml: MISSING" in captured.out


def test_main_combined_json_and_check_paths_success(capsys):
    """Verify main(['--json', '--check-paths']) outputs JSON and returns 0 on success."""
    exit_code = smoke_checker.main(["--json", "--check-paths"])
    assert exit_code == 0
    captured = capsys.readouterr()
    data = json.loads(captured.out)
    assert data["paths"]["Cargo.toml"] is True


def test_main_combined_json_and_check_paths_failure(monkeypatch, capsys):
    """Verify main(['--json', '--check-paths']) outputs JSON and returns 1 on missing file."""
    monkeypatch.setattr(
        smoke_checker,
        "check_repo_paths",
        lambda base_dir=None: {"Cargo.toml": False, "AGENTS.md": True, "GLOSSARY.md": True},
    )
    exit_code = smoke_checker.main(["--json", "--check-paths"])
    assert exit_code == 1
    captured = capsys.readouterr()
    data = json.loads(captured.out)
    assert data["paths"]["Cargo.toml"] is False


# ---------------------------------------------------------------------------
# CLI integration tests: subprocess execution
# ---------------------------------------------------------------------------

def test_cli_subprocess_default():
    """Verify running python scripts/smoke_checker.py prints report and exits 0."""
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH)],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
    assert "=== Smoke Check Report ===" in res.stdout
    assert "Cargo.toml: OK" in res.stdout


def test_cli_subprocess_json_flag():
    """Verify running python scripts/smoke_checker.py --json emits valid JSON (VAL-SMOKE-002)."""
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--json"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
    data = json.loads(res.stdout)
    assert "environment" in data
    assert "paths" in data
    assert "git" in data
    assert data["environment"]["platform"] == sys.platform
    assert data["paths"]["Cargo.toml"] is True
    assert data["git"]["is_git_repo"] is True


def test_cli_subprocess_check_paths_flag_success():
    """Verify running python scripts/smoke_checker.py --check-paths exits 0 (VAL-SMOKE-003)."""
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--check-paths"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0


def test_cli_subprocess_check_paths_flag_failure(tmp_path):
    """Verify running python scripts/smoke_checker.py --check-paths exits non-zero on missing files."""
    env = os.environ.copy()
    env["SMOKE_CHECKER_BASE_DIR"] = str(tmp_path)
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--check-paths"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        env=env,
    )
    assert res.returncode != 0
    assert res.returncode == 1


def test_cli_subprocess_combined_json_and_check_paths(tmp_path):
    """Verify combined flags in subprocess for both success and failure cases."""
    # Success case in repo root
    res_ok = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--json", "--check-paths"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res_ok.returncode == 0
    data_ok = json.loads(res_ok.stdout)
    assert data_ok["paths"]["Cargo.toml"] is True

    # Failure case with empty directory
    env = os.environ.copy()
    env["SMOKE_CHECKER_BASE_DIR"] = str(tmp_path)
    res_fail = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--json", "--check-paths"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        env=env,
    )
    assert res_fail.returncode == 1
    data_fail = json.loads(res_fail.stdout)
    assert data_fail["paths"]["Cargo.toml"] is False


def test_cli_subprocess_help_flag():
    """Verify python scripts/smoke_checker.py --help lists CLI options."""
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--help"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
    assert "--json" in res.stdout
    assert "--check-paths" in res.stdout


def test_cli_subprocess_invalid_flag():
    """Verify running smoke_checker.py with unknown flag exits non-zero."""
    res = subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--nonexistent-flag-xyz"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode != 0
