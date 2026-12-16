#!/usr/bin/env python3
"""Local Codex learning: track outcomes and offer evidence on demand.

No transcript reads, network calls, model calls, shell execution or Git writes.
Raw commands, tool outputs, user prompts and assistant replies are not persisted.
Adapted from Binary scripts/codex_round_learning.py and .codex/hooks.json.
See .codex/hooks.json for wiring and AGENTS.md for semantic reflection.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

PROJECT = Path(__file__).resolve().parents[1]
TOPICS = ('general', 'deploy', 'test', 'broker', 'validation', 'research', 'hooks')
SEEDS = PROJECT / ".codex" / "round-lessons.json"


def seed(store):
    """Import reviewed evidence once, even when the prompt hook is replayed."""
    entries = json.loads(SEEDS.read_text())
    lessons = store.load("lessons.json", [])
    by_id = {entry["id"]: entry for entry in lessons}
    changed = False
    for entry in entries:
        key = lesson_id(entry["topic"], entry["lesson"])
        if key in by_id and entry["evidence"] in by_id[key]["evidence"]:
            continue
        by_id[key] = remember(lessons, **entry)
        changed = True
    if changed:
        store.save("lessons.json", lessons)
    return entries


def lesson_id(topic, lesson):
    return hashlib.sha256((topic + "\n" + lesson).encode()).hexdigest()


def remember(lessons, topic, title, lesson, evidence, module=None, phase=None):
    # Preserve historical IDs and attach explicit scopes to the same evidence.
    key = lesson_id(topic, lesson)
    entry = next((row for row in lessons if row["id"] == key), None)
    if entry is None:
        entry = {"id": key, "topic": topic, "title": title, "lesson": lesson,
                 "first_seen": now(), "occurrences": 0, "evidence": []}
        lessons.append(entry)
    if evidence not in entry["evidence"]:
        entry["evidence"].append(evidence)
        entry["occurrences"] += 1
    if module or phase:
        scope = {"module": module, "phase": phase}
        if scope not in entry.setdefault("scopes", []):
            entry["scopes"].append(scope)
    entry["last_seen"] = now()
    return entry


def now():
    return datetime.now(timezone.utc).isoformat()


class Store:
    def __init__(self, root=None):
        key = hashlib.sha256(str(PROJECT).encode()).hexdigest()
        self.root = Path(root) if root else Path.home() / ".codex" / "round-learning" / key

    def load(self, name, default):
        path = self.root / name
        return json.loads(path.read_text()) if path.exists() else default

    def save(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(value, stream, ensure_ascii=False, indent=2)
                stream.write("\n")
            temporary.replace(path)
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)

    @contextmanager
    def locked(self):
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        descriptor = os.open(self.root / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(descriptor, "r+") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            yield

    def remember(self, topic, title, lesson, evidence, module=None, phase=None):
        lessons = self.load("lessons.json", [])
        entry = remember(lessons, topic, title, lesson, evidence, module, phase)
        self.save("lessons.json", lessons)
        return entry


def round_name(event):
    # Opaque hashes prevent event IDs from becoming filesystem paths.
    identity = json.dumps([event.get("session_id"), event.get("turn_id")])
    return "rounds/" + hashlib.sha256(identity.encode()).hexdigest() + ".json"


def belongs_here(event):
    cwd = event.get("cwd")
    return isinstance(cwd, str) and Path(cwd).resolve().is_relative_to(PROJECT)


def tool_outcome(response):
    """Read status from the tool envelope. Shell output is never a diagnosis."""
    if isinstance(response, str):
        try:
            response = json.loads(response)
        except ValueError:
            return None
    if isinstance(response, list):
        states = [tool_outcome(part) for part in response]
    elif isinstance(response, dict):
        code = response.get("exit_code", response.get("exitCode"))
        if response.get("isError") is True or (type(code) is int and code != 0):
            return "failed"
        if type(code) is int:
            return "completed"
        if response.get("session_id") is not None:
            return "running"
        states = [tool_outcome(response[key]) for key in
                  ("result", "structuredContent", "content", "text") if key in response]
    else:
        return None
    for state in ("failed", "running", "completed"):
        if state in states:
            return state
    return None


def observe(store, event):
    if not event.get("session_id") or not event.get("turn_id"):
        return
    outcome = tool_outcome(event.get("tool_response"))
    if outcome == "running":
        return
    name = round_name(event)
    state = store.load(name, {"started_at": now(), "shell_calls": 0,
                             "failed_calls": 0, "calls": {}, "lessons": []})
    call = event.get("tool_use_id")
    if not call or call in state["calls"]:
        return
    tool_input = event.get("tool_input")
    command = tool_input.get("command", tool_input.get("cmd", "")) if isinstance(tool_input, dict) else ""
    if not isinstance(command, str):
        command = ""
    fingerprint = hashlib.sha256(command.encode()).hexdigest()
    state["calls"][call] = fingerprint
    state["shell_calls"] += 1
    state["failed_calls"] += int(outcome == "failed")
    if outcome is None:
        state["unknown_calls"] = state.get("unknown_calls", 0) + 1
    store.save(name, state)


def finish(store, event):
    name = round_name(event)
    state = store.load(name, None)
    if state is None or state.get("finished_at"):
        return
    state["finished_at"] = now()
    calls = list(state["calls"].values())
    state["repeated_commands"] = len(calls) - len(set(calls))
    # Repeats include legitimate polling/checks. They are observations, not errors.
    state["elapsed_seconds"] = (datetime.fromisoformat(state["finished_at"]) -
                                datetime.fromisoformat(state["started_at"])).total_seconds()
    store.save(name, state)


def context(store):
    """Emit only schema-defined topics and counts, independent of prompt text."""
    lessons = store.load("lessons.json", [])
    counts = {topic: 0 for topic in TOPICS}
    for entry in lessons:
        topic = entry["topic"]
        if topic in counts:
            counts[topic] += 1
    summary = ", ".join(f"{topic}={count}" for topic, count in counts.items() if count)
    return (f"Local advisory lessons ({len(lessons)} total). {summary}. "
            "Use python3 scripts/codex_round_learning.py index --topic TOPIC for titles, "
            "then show --ref NUMBER for relevant evidence. Plain show reads all records. "
            "Check advice against current instructions and facts.")


def select(lessons, args):
    """Choose records by explicit metadata only. Keep all unscoped history available."""
    # The store only appends. Assign local references before filtering.
    for ref, row in enumerate(lessons, start=1):
        if args.topic and row["topic"] not in args.topic:
            continue
        if args.ref and ref not in args.ref:
            continue
        if args.module or args.phase:
            if not any((not args.module or scope["module"] == args.module)
                       and (not args.phase or scope["phase"] == args.phase)
                       for scope in row.get("scopes", [])):
                continue
        if args.action == "index":
            yield {"ref": ref, **{k: row[k] for k in ("topic", "title", "scopes") if k in row}}
        else:
            yield row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("observe", "finish", "context", "seed"):
        commands.add_parser(action)
    record = commands.add_parser("record", help="Record an observed fact with evidence")
    record.add_argument("--topic", choices=TOPICS, default="general")
    for field in ("title", "lesson", "evidence"):
        record.add_argument("--" + field, required=True)
    for action in ("index", "show"):
        read = commands.add_parser(action, help="List titles" if action == "index" else "Read full evidence")
        read.add_argument("--topic", action="append", help="Exact topic, repeatable")
        read.add_argument("--ref", type=int, action="append", help="Local index number, repeatable")
    for action in ("record", "index", "show"):
        cmd = commands.choices[action]
        cmd.add_argument("--module", help="Exact project module or relative path")
        cmd.add_argument("--phase", help="Exact workflow phase")
    args = parser.parse_args()
    store = Store()
    if args.action == "record":
        if not all(value.strip() for value in [args.title, args.lesson, args.evidence]):
            parser.error("record requires --title, --lesson and --evidence")
        with store.locked():
            store.remember(args.topic, args.title.strip(), args.lesson.strip(), args.evidence.strip(),
                           args.module, args.phase)
        print("Lesson saved locally.")
        return
    if args.action == "seed":
        with store.locked():
            seed(store)
        print("Verified round lessons saved locally.")
        return
    if args.action in ("index", "show"):
        rows = list(select(store.load("lessons.json", []), args))
        print(json.dumps(rows, ensure_ascii=False, indent=2 if args.action == "show" else None))
        return
    # Hook input is data only. Never read transcript_path or execute its contents.
    event = json.load(sys.stdin)
    if not belongs_here(event):
        print("{}")
        return
    with store.locked():
        if args.action == "observe":
            observe(store, event)
        elif args.action == "finish":
            finish(store, event)
        else:
            seed(store)
            if event.get("session_id") and event.get("turn_id"):
                name = round_name(event)
                if store.load(name, None) is None:
                    store.save(name, {"started_at": now(), "shell_calls": 0,
                                      "failed_calls": 0, "calls": {}, "lessons": []})
            message = context(store)
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                                      "additionalContext": message}}))
            return
    # Never block Stop, tools or prompts; never start a reflection/model loop.
    print("{}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Keep the failure visible without echoing potentially sensitive input.
        print(json.dumps({"systemMessage": "Local round learning failed (" + type(error).__name__ +
                          "). Work may continue; inspect the local learning store."}))
