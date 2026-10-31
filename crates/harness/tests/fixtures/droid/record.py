#!/usr/bin/env python3
"""Records a real Droid session for the replay tests.

Stands in for `droid`: runs the real one (DROID_RECORD_REAL) with the same
arguments, directory and environment, passes stdio through, and appends
every frame to `<DROID_RECORD_INTO>/<start ns>-<pid>.ndjson` as
{"dir": "out" | "in", "frame": ...} ("out" is what the driver sent). Turn a
test's recordings into its replay scenario with
`fake-droid.py convert <recording dir> <scenario>`.
"""
import json
import os
import subprocess
import sys
import threading
import time

real = os.environ["DROID_RECORD_REAL"]
out_dir = os.environ["DROID_RECORD_INTO"]
os.makedirs(out_dir, exist_ok=True)
log_path = os.path.join(out_dir, f"{time.time_ns()}-{os.getpid()}.ndjson")
lock = threading.Lock()


def record(direction, line):
    try:
        frame = json.loads(line)
    except ValueError:
        return
    with lock, open(log_path, "a", encoding="utf-8") as log:
        log.write(json.dumps({"dir": direction, "cwd": os.getcwd(), "frame": frame}) + "\n")


child = subprocess.Popen(
    [real, *sys.argv[1:]],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    bufsize=0,
)


def pump_in():
    for line in sys.stdin.buffer:
        record("out", line)
        child.stdin.write(line)
        child.stdin.flush()
    child.stdin.close()


threading.Thread(target=pump_in, daemon=True).start()
for line in child.stdout:
    record("in", line)
    sys.stdout.buffer.write(line)
    sys.stdout.buffer.flush()
sys.exit(child.wait())
