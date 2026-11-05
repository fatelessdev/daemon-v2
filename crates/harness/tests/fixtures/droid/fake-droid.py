#!/usr/bin/env python3
"""A stand-in `droid exec --input-format stream-jsonrpc`: replays a scenario
recorded from the real Droid (see record.py).

A scenario is NDJSON. `{"process": n}` starts the steps of the n-th process
a test launches (counted in DROID_FAKE_STATE); then, one step per line:
  {"expect": "<method>" | "@reply", "bind": {"$ID3": ["id"]}}
      wait for the driver to send that request (or an answer to one of
      Droid's requests); frames arriving out of order are kept for later
      expects. Binds values from it.
  {"emit": <frame>}   write a frame; "$NAME" strings (bound ids, and $CWD,
      the directory the driver launched us in) are replaced.
  {"write": {"path": "<under .factory>", "lines": [...]}}
      write a file in Droid's home, as Droid writes a subagent's transcript.
After its last step the process reads until the driver closes stdin.

`fake-droid.py convert <recording dir> <scenario>` turns record.py's
recordings (and the sessions directory a live test copies beside them)
into a scenario.
"""
import json
import os
import sys


def substitute(value, values):
    if isinstance(value, dict):
        return {k: substitute(v, values) for k, v in value.items()}
    if isinstance(value, list):
        return [substitute(v, values) for v in value]
    if isinstance(value, str):
        if value in values:
            return values[value]
        for name in sorted(values, key=len, reverse=True):
            if isinstance(values[name], str):
                value = value.replace(name, values[name])
    return value


def convert(recordings, scenario):
    sessions = os.path.join(recordings, "sessions")
    transcripts = {}
    for root, _, files in os.walk(sessions):
        for name in files:
            if name.endswith(".jsonl"):
                transcripts[name[: -len(".jsonl")]] = os.path.join(root, name)
    steps = []
    logs = sorted(f for f in os.listdir(recordings) if f.endswith(".ndjson"))
    # A session's own transcript is there from the start: the daemon answers
    # reads of it from disk, so the fake daemon reads it (`sessions/replay`).
    # A subagent's is written when the recording names it (below).
    children = set()
    for log in logs:
        for line in open(os.path.join(recordings, log), encoding="utf-8"):
            notification = (json.loads(line)["frame"].get("params") or {}).get("notification") or {}
            if notification.get("type") == "child_session_available":
                children.add(notification.get("childSessionId"))
    own = [
        {"write": {"path": f"sessions/replay/{session}.jsonl", "lines": [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]}}
        for session, path in sorted(transcripts.items())
        if session not in children
    ]
    for number, log in enumerate(logs, 1):
        steps.append({"process": number})
        if number == 1:
            steps.extend(own)
        ids = {}
        for line in open(os.path.join(recordings, log), encoding="utf-8"):
            record = json.loads(line)
            frame, cwd = record["frame"], record["cwd"]
            if record["dir"] == "out":
                if frame.get("type") == "response":
                    steps.append({"expect": "@reply"})
                else:
                    name = f"$ID{len(ids) + 1}"
                    ids[frame["id"]] = name
                    steps.append({"expect": frame["method"], "bind": {name: ["id"]}})
                continue
            if frame.get("type") == "response" and frame.get("id") in ids:
                frame["id"] = ids[frame["id"]]
            frame = substitute(frame, {cwd: "$CWD"})
            # `list_skills` answers with every skill's whole file; the driver
            # reads only name, description and path, so the replay keeps those.
            result = frame.get("result")
            if isinstance(result, dict) and isinstance(result.get("skills"), list):
                for skill in result["skills"]:
                    skill.pop("content", None)
            steps.append({"emit": frame})
            notification = (frame.get("params") or {}).get("notification") or {}
            child = notification.get("childSessionId")
            if notification.get("type") == "child_session_available" and child in transcripts:
                lines = [json.loads(l) for l in open(transcripts[child], encoding="utf-8") if l.strip()]
                steps.append({"write": {"path": f"sessions/replay/{child}.jsonl", "lines": lines}})
    with open(scenario, "w", encoding="utf-8", newline="\n") as out:
        for step in steps:
            out.write(json.dumps(step) + "\n")


def next_process(state):
    os.makedirs(state, exist_ok=True)
    number = 1
    while True:
        try:
            os.close(os.open(os.path.join(state, f"process-{number}"), os.O_CREAT | os.O_EXCL))
            return number
        except FileExistsError:
            number += 1


def replay():
    steps = [json.loads(l) for l in open(os.environ["DROID_FAKE_SCENARIO"], encoding="utf-8") if l.strip()]
    number = next_process(os.environ["DROID_FAKE_STATE"])
    start = next(i for i, s in enumerate(steps) if s.get("process") == number) + 1
    end = next((i for i, s in enumerate(steps[start:], start) if "process" in s), len(steps))
    home = os.path.join(os.environ.get("FACTORY_HOME_OVERRIDE") or os.path.expanduser("~"), ".factory")
    values = {"$CWD": os.getcwd()}
    buffered = []

    def read_frame():
        line = sys.stdin.readline()
        return json.loads(line) if line else None

    # The fake daemon asks for the context window by the older Droid's name;
    # newer recordings took it as `get_context_breakdown`.
    context = {"droid.get_context_stats", "droid.get_context_breakdown"}

    def matches(frame, expected):
        if expected == "@reply":
            return frame.get("type") == "response"
        if expected in context:
            return frame.get("method") in context
        return frame.get("method") == expected

    def take(expected):
        for index, frame in enumerate(buffered):
            if matches(frame, expected):
                return buffered.pop(index)
        while True:
            frame = read_frame()
            if frame is None:
                sys.exit(0)
            if matches(frame, expected):
                return frame
            buffered.append(frame)

    for step in steps[start:end]:
        if "expect" in step:
            frame = take(step["expect"])
            for name, path in step.get("bind", {}).items():
                value = frame
                for key in path:
                    value = value[key]
                values[name] = value
        elif "emit" in step:
            sys.stdout.write(json.dumps(substitute(step["emit"], values)) + "\n")
            sys.stdout.flush()
        elif "write" in step:
            path = os.path.join(home, *step["write"]["path"].split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            # Whole or not at all: the fake daemon serves whatever it finds as
            # the finished subagent's history, the moment the file exists.
            partial = path + ".partial"
            with open(partial, "w", encoding="utf-8") as transcript:
                for line in step["write"]["lines"]:
                    transcript.write(json.dumps(line) + "\n")
            os.replace(partial, path)
    while read_frame() is not None:
        pass


if sys.argv[1:2] == ["--version"]:
    print("1.0.0")
elif sys.argv[1:2] == ["convert"]:
    convert(sys.argv[2], sys.argv[3])
else:
    replay()
