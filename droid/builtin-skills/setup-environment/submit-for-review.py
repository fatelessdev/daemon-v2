"""Publish a review handoff, not a test result or approval. No shell execution."""

import hashlib
import json
import os
import stat
import sys
import tempfile
import uuid
from pathlib import Path

MAX_SCRIPT_LENGTH = 10_000
MAX_COMBINED_CHECK_BYTES = 256 * 1024
MAX_REPOS = 200


def digest(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Expected a regular script file")
        data = stream.read(MAX_SCRIPT_LENGTH * 4 + 1)
    if len(data) > MAX_SCRIPT_LENGTH * 4:
        raise ValueError(f"{path.name}: script exceeds the length limit")
    try:
        script = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ValueError(f"{path.name}: expected UTF-8 text") from error
    if len(script.encode("utf-16-le")) // 2 > MAX_SCRIPT_LENGTH:
        raise ValueError(f"{path.name}: script exceeds the length limit")
    if "\0" in script:
        raise ValueError(f"{path.name}: remove NUL bytes")
    if "\r" in script:
        raise ValueError(f"{path.name}: use LF instead of carriage returns")
    if not script.strip():
        raise ValueError(f"{path.name}: script is blank")
    return hashlib.sha256(data).hexdigest(), len(data)


def submit(home, session_id, urls):
    session_id = str(uuid.UUID(session_id))
    marker = home / f"factory-environment-review-{session_id}.json"
    if urls == ["--withdraw"]:
        marker.unlink(missing_ok=True)
        return
    if not 1 <= len(urls) <= MAX_REPOS or len(set(urls)) != len(urls):
        raise ValueError(
            "Pass the assigned repository URLs once each, in assignment order"
        )
    candidate, _ = digest(home / "factory-environment-setup.sh")
    checks = []
    total = 0
    for index, url in enumerate(urls, 1):
        check, size = digest(home / f"factory-environment-check-{index}.sh")
        checks.append({"url": url, "checkSha256": check})
        total += size
    if total > MAX_COMBINED_CHECK_BYTES:
        raise ValueError("Combined repository checks exceed the script budget")
    draft = {
        "sessionId": session_id,
        "submissionId": str(uuid.uuid4()),
        "candidateSha256": candidate,
        "repositories": checks,
    }
    with tempfile.NamedTemporaryFile(mode="w", dir=home, delete=False) as tmp:
        try:
            json.dump(draft, tmp, separators=(",", ":"))
            tmp.flush()
            os.replace(tmp.name, marker)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        submit(Path.home(), os.environ["FACTORY_SESSION_ID"], sys.argv[1:])
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"Could not update the review draft: {error}")
    print(
        "Draft withdrawn."
        if sys.argv[1:] == ["--withdraw"]
        else "Draft submitted for human review. No build has been started."
    )
