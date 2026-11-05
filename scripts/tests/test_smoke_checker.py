import json
import subprocess
import sys
from pathlib import Path

import pytest

# Ensure repo root is on sys.path
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import smoke_checker


def test_get_env_info():
    info = smoke_checker.get_env_info()
    assert isinstance(info, dict)
    assert "version" in info or "python_version" in info
    assert "platform" in info
    assert "executable" in info
    assert info["platform"] == sys.platform
    assert info["executable"] == sys.executable


def test_check_repo_paths_default():
    paths = smoke_checker.check_repo_paths()
    assert isinstance(paths, dict)
    assert "Cargo.toml" in paths
    assert "AGENTS.md" in paths
    assert "GLOSSARY.md" in paths
    # All these critical files exist in the repo root
    assert paths["Cargo.toml"] is True
    assert paths["AGENTS.md"] is True
    assert paths["GLOSSARY.md"] is True


def test_check_repo_paths_custom_dir(tmp_path):
    # Empty dir: all should be False
    paths = smoke_checker.check_repo_paths(base_dir=tmp_path)
    assert paths["Cargo.toml"] is False
    assert paths["AGENTS.md"] is False
    assert paths["GLOSSARY.md"] is False

    # Create only Cargo.toml
    (tmp_path / "Cargo.toml").write_text("[package]\nname = 'test'")
    paths_partial = smoke_checker.check_repo_paths(base_dir=tmp_path)
    assert paths_partial["Cargo.toml"] is True
    assert paths_partial["AGENTS.md"] is False
    assert paths_partial["GLOSSARY.md"] is False


def test_check_git_status():
    status = smoke_checker.check_git_status()
    assert isinstance(status, dict)
    assert "is_git_repo" in status
    assert status["is_git_repo"] is True
    assert "branch" in status
    assert "commit" in status
    assert "is_clean" in status


def test_cli_default_execution():
    script_path = REPO_ROOT / "scripts" / "smoke_checker.py"
    res = subprocess.run(
        [sys.executable, str(script_path)],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
    stdout = res.stdout
    assert "Python" in stdout
    assert sys.platform in stdout or "Platform" in stdout
    assert "Cargo.toml" in stdout
    assert "AGENTS.md" in stdout
    assert "GLOSSARY.md" in stdout


def test_cli_json_flag():
    script_path = REPO_ROOT / "scripts" / "smoke_checker.py"
    res = subprocess.run(
        [sys.executable, str(script_path), "--json"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
    data = json.loads(res.stdout)
    assert "environment" in data
    assert "paths" in data
    assert "git" in data
    assert data["paths"]["Cargo.toml"] is True


def test_cli_check_paths_flag():
    script_path = REPO_ROOT / "scripts" / "smoke_checker.py"
    res = subprocess.run(
        [sys.executable, str(script_path), "--check-paths"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0
