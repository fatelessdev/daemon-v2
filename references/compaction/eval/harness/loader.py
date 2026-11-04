"""Claude Code transcript (.jsonl) -> list of events, scrubbed and ingest-shaped."""
import json

from common import scrub, shape_tool_result, tokens_of, render_event, est_tokens


def _text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for p in content:
            if isinstance(p, dict):
                if p.get("type") == "text":
                    out.append(p.get("text", ""))
                elif p.get("type") == "image":
                    out.append("[image]")
            else:
                out.append(str(p))
        return "\n".join(out)
    return str(content)


def load_claude_code(path):
    events = []

    def add(kind, text, **kw):
        text = scrub(text)
        if not text.strip():
            return
        e = {"id": len(events) + 1, "kind": kind, "text": text, **kw}
        if kind == "tool_result":
            e["text"] = shape_tool_result(text, e["id"])
        events.append(e)

    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                d = json.loads(line)
            except Exception:
                continue
            t = d.get("type")
            if t not in ("user", "assistant") or d.get("isMeta") or d.get("isSidechain"):
                continue
            c = (d.get("message") or {}).get("content")
            if t == "user":
                if isinstance(c, str):
                    add("user", c)
                    continue
                for p in c or []:
                    if p.get("type") == "text":
                        add("user", p.get("text", ""))
                    elif p.get("type") == "tool_result":
                        add("tool_result", _text_of(p.get("content")), error=bool(p.get("is_error")))
            else:
                for p in c or []:
                    if p.get("type") == "text":
                        add("assistant", p.get("text", ""))
                    elif p.get("type") == "tool_use":
                        args = p.get("input") or {}
                        add("tool_call", json.dumps(args, ensure_ascii=False)[:4000], tool=p.get("name", ""))
    return events


def _codex_text(content):
    if isinstance(content, str):
        return content
    out = []
    for p in content or []:
        if isinstance(p, dict):
            if p.get("type") in ("input_text", "output_text", "text"):
                out.append(p.get("text", ""))
            elif p.get("type") in ("input_image", "image"):
                out.append("[image]")
    return "\n".join(out)


# Harness-injected user-role context in Codex rollouts, not text the user typed.
_CODEX_CONTEXT = ("<environment_context", "<recommended_plugins", "<user_instructions", "# AGENTS.md",
                  "<app-context", "<permissions", "<collaboration_mode", "<turn_aborted", "<skill")


def load_codex(path):
    """Codex rollout (.jsonl) -> events. Uses response_item records only; skips reasoning, the
    developer prompt, injected context, and `compacted` replacement histories (Codex's own compaction)."""
    events = []

    def add(kind, text, **kw):
        text = scrub(text)
        if not text.strip():
            return
        e = {"id": len(events) + 1, "kind": kind, "text": text, **kw}
        if kind == "tool_result":
            e["text"] = shape_tool_result(text, e["id"])
        events.append(e)

    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                d = json.loads(line)
            except Exception:
                continue
            if d.get("type") != "response_item":
                continue
            p = d.get("payload") or {}
            t = p.get("type")
            if t == "message":
                role, text = p.get("role"), _codex_text(p.get("content"))
                if role == "user" and not text.lstrip().startswith(_CODEX_CONTEXT):
                    add("user", text)
                elif role == "assistant":
                    add("assistant", text)
            elif t in ("function_call", "custom_tool_call"):
                args = p.get("arguments") if t == "function_call" else p.get("input")
                add("tool_call", str(args or "")[:4000], tool=p.get("name", ""))
            elif t in ("function_call_output", "custom_tool_call_output"):
                out = p.get("output")
                if isinstance(out, dict):
                    out = out.get("content") or json.dumps(out, ensure_ascii=False)
                add("tool_result", _codex_text(out) if isinstance(out, list) else str(out or ""))
    return events


def load_any(path):
    return load_codex(path) if "rollout-" in path.replace("\\", "/").rsplit("/", 1)[-1] else load_claude_code(path)


def prefix(events, max_tokens):
    """Cut the session to its first max_tokens, ending at a turn boundary (not between a call and its result)."""
    out, tok = [], 0
    for e in events:
        t = est_tokens(render_event(e))
        if tok + t > max_tokens and e["kind"] != "tool_result":
            break
        out.append(e)
        tok += t
    return out


def renumber(events):
    for i, e in enumerate(events, 1):
        e["id"] = i
    return events
