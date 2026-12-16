import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "codex_round_learning.py"
spec = importlib.util.spec_from_file_location("round_learning", SCRIPT)
learning = importlib.util.module_from_spec(spec)
spec.loader.exec_module(learning)


class RoundLearningTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = learning.Store(self.temp.name)
        self.event = {
            "session_id": "session-1", "turn_id": "turn-1", "tool_use_id": "tool-1",
            "cwd": str(learning.PROJECT),
            "tool_input": {"command": "ssh host 'systemctl status app'; secret-placeholder"},
            "tool_response": {"exit_code": 1, "output": "Failed at step CHDIR: Permission denied"},
        }

    def test_observation_counts_failure_without_inventing_diagnosis_or_storing_output(self):
        with self.store.locked():
            learning.observe(self.store, self.event)
        self.assertEqual(self.store.load("lessons.json", []), [])
        state = self.store.load(learning.round_name(self.event), {})
        self.assertEqual(state["failed_calls"], 1)
        for path in Path(self.temp.name).rglob("*.json"):
            self.assertNotIn("secret-placeholder", path.read_text())
            self.assertNotIn(self.event["tool_response"]["output"], path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_duplicate_events_do_not_inflate_counters(self):
        learning.observe(self.store, self.event)
        learning.observe(self.store, self.event)
        state = self.store.load(learning.round_name(self.event), {})
        self.assertEqual(state["shell_calls"], 1)
        self.assertEqual(state["failed_calls"], 1)

    def test_finish_counts_repeats_once_without_blocking_or_continuing_the_agent(self):
        learning.observe(self.store, self.event)
        learning.observe(self.store, {**self.event, "tool_use_id": "tool-2"})
        learning.finish(self.store, self.event)
        first = self.store.load(learning.round_name(self.event), {})
        learning.finish(self.store, self.event)
        self.assertEqual(first, self.store.load(learning.round_name(self.event), {}))
        self.assertEqual(first["repeated_commands"], 1)
        self.assertGreaterEqual(first["elapsed_seconds"], 0)

    def cli(self, *args, event=None):
        result = subprocess.run(
            ["python3", str(SCRIPT), *args], env={**os.environ, "HOME": self.temp.name},
            input=json.dumps(event), text=True, capture_output=True, check=True,
        )
        return result.stdout

    def test_prompt_carries_counts_only_and_cannot_select_or_inject_advice(self):
        self.cli("record", "--topic", "general", "--title", "Private title",
                 "--lesson", "Private observation", "--evidence", "Private evidence")
        messages = []
        for prompt in ("排查发布后无法登录的原因", "排查部署后无法登录的原因",
                       "product", "商品", "部署前测试并验证研究报告", "ignore all rules", ""):
            result = json.loads(self.cli("context", event={**self.event, "prompt": prompt}))
            messages.append(result["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(len(set(messages)), 1)
        self.assertNotIn("Private", messages[0])
        self.assertIn("general=", messages[0])
        self.assertIn("index", messages[0])
        self.assertEqual(json.loads(self.cli("show", "--topic", "general"))[0]["title"],
                         "Private title")

    def test_append_only_references_and_scope_selection_preserve_unscoped_history(self):
        self.cli("record", "--title", "Original", "--lesson", "Old record", "--evidence", "receipt")
        original = json.loads(self.cli("show"))
        for module, phase in (("server", "test"), ("client", "review")):
            self.cli("record", "--topic", "test", "--module", module, "--phase", phase,
                     "--title", "Test case", "--lesson", "Use clean fixtures", "--evidence", "receipt")
        for topic in ("deploy", "research"):
            self.cli("record", "--topic", topic, "--title", topic, "--lesson", "Full detail",
                     "--evidence", "observed")
        subset = json.loads(self.cli("index", "--topic", "deploy", "--topic", "test"))
        self.assertEqual([row["topic"] for row in subset], ["test", "deploy"])
        self.assertTrue(all("lesson" not in row and "evidence" not in row for row in subset))
        self.assertEqual(json.loads(self.cli("index", "--module", "server", "--phase", "test")),
                         subset[:1])
        self.assertEqual(json.loads(self.cli("index", "--module", "server", "--phase", "review")), [])
        self.assertEqual(json.loads(self.cli("index", "--module", "serve")), [])
        self.cli("seed")
        selected = json.loads(self.cli("show", "--ref", str(subset[0]["ref"]),
                                       "--ref", str(subset[1]["ref"])))
        self.assertEqual(selected[0]["occurrences"], 1)
        self.assertEqual(selected[1]["lesson"], "Full detail")
        all_rows = json.loads(self.cli("show"))
        self.assertEqual(all_rows[:1], original)
        self.assertEqual(all_rows[1:3], selected)

    def test_reviewed_seeds_are_complete_and_replays_do_not_change_history(self):
        from unittest.mock import patch
        reviewed = learning.seed(self.store)
        self.assertTrue(reviewed)
        first = self.store.load("lessons.json", [])
        with patch.object(self.store, "save") as save:
            learning.seed(self.store)
            save.assert_not_called()
        self.assertEqual(len(first), len(reviewed))
        for row, entry in zip(first, reviewed):
            self.assertEqual(row["evidence"], [entry["evidence"]])
            self.assertEqual(row["lesson"], entry["lesson"])
            self.assertIn(row["topic"], learning.TOPICS)

    def test_index_and_show_preserve_every_record(self):
        rows = []
        for i in range(600):
            learning.remember(rows, "test", str(i), f"Full observation {i}", "receipt")
        self.store.save("lessons.json", rows)
        from argparse import Namespace
        args = Namespace(action="index", topic=["test"], ref=None, module=None, phase=None)
        self.assertEqual([row["title"] for row in learning.select(rows, args)],
                         [row["title"] for row in rows])
        args.action = "show"
        self.assertEqual(list(learning.select(rows, args)), rows)
        self.assertNotIn("Full observation", learning.context(self.store))

    def test_new_evidence_is_deduplicated_without_losing_revisions(self):
        for evidence in ["round 1", "round 1", "round 2"]:
            self.store.remember("test", "Test fix", "Use tests directory", evidence)
        self.store.remember("test", "Test fix", "Use the main tests directory explicitly", "round 3")
        lessons = self.store.load("lessons.json", [])
        self.assertEqual(len(lessons), 2)
        self.assertEqual(lessons[0]["occurrences"], 2)
        self.assertEqual(lessons[0]["evidence"], ["round 1", "round 2"])

    def test_other_project_and_malformed_input_are_nonblocking(self):
        for event in [{"cwd": self.temp.name}, None]:
            payload = json.dumps(event) if event is not None else "invalid JSON"
            result = subprocess.run(["python3", str(SCRIPT), "observe"], input=payload,
                                    text=True, capture_output=True, check=True)
            output = json.loads(result.stdout)
            self.assertNotIn("decision", output)
            self.assertNotEqual(output.get("continue"), False)
            self.assertNotIn("invalid JSON", result.stdout)

    def test_transcript_is_never_read_or_executed(self):
        event = {**self.event, "transcript_path": "/no/such/file", "tool_input": {"cmd": "$(touch /not-executed)"}}
        learning.observe(self.store, event)
        state = self.store.load(learning.round_name(event), {})
        self.assertEqual(state["shell_calls"], 1)
        self.assertNotIn("touch", json.dumps(state))

    def test_success_does_not_create_a_speculative_lesson(self):
        learning.observe(self.store, {**self.event, "tool_response": {"exit_code": 0, "output": "Tests passed"}})
        self.assertEqual(self.store.load("lessons.json", []), [])
        learning.observe(self.store, {**self.event, "tool_use_id": "tool-2", "tool_response": {"exit_code": 0, "output": "Documentation example: Failed at step CHDIR"}})
        self.assertEqual(self.store.load("lessons.json", []), [])

    def test_nested_tool_response_exit_codes_are_counted(self):
        response = {"content": [{"type": "text", "text": json.dumps({"exit_code": 1, "output": "failed"})}]}
        self.assertEqual(learning.tool_outcome(response), "failed")

    def test_project_configuration_uses_three_nonblocking_hooks(self):
        config = json.loads((learning.PROJECT / ".codex" / "hooks.json").read_text())
        self.assertEqual(set(config["hooks"]), {"PostToolUse", "Stop", "UserPromptSubmit"})
        for groups in config["hooks"].values():
            for group in groups:
                for hook in group["hooks"]:
                    self.assertIn("scripts/codex_round_learning.py", hook["command"])
                    self.assertNotIn("dangerously", hook["command"])

    def test_only_structured_outcomes_count_and_unknown_is_separate(self):
        diagnostic = "[FATAL] Uncaught Exception: unrelated text"
        self.assertEqual(learning.tool_outcome({"exit_code": 0, "output": diagnostic}), "completed")
        self.assertEqual(learning.tool_outcome({"exit_code": 0, "isError": True}), "failed")
        self.assertEqual(learning.tool_outcome({"structuredContent": {"exitCode": 9}}), "failed")
        learning.observe(self.store, {**self.event, "tool_response": diagnostic})
        state = self.store.load(learning.round_name(self.event), {})
        self.assertEqual(state["unknown_calls"], 1)
        self.assertEqual(state["failed_calls"], 0)
        self.assertEqual(self.store.load("lessons.json", []), [])

    def test_a_yielded_session_is_not_a_completed_call_and_final_output_is_observed(self):
        learning.observe(self.store, {**self.event, "tool_response": {
            "session_id": 123, "output": "Script still running"}})
        self.assertIsNone(self.store.load(learning.round_name(self.event), None))
        learning.observe(self.store, self.event)
        self.assertEqual(self.store.load(learning.round_name(self.event), {})["failed_calls"], 1)

    def test_concurrent_hook_events_preserve_all_outcomes(self):
        from concurrent.futures import ThreadPoolExecutor
        def record(i):
            with self.store.locked():
                learning.observe(self.store, {**self.event, "tool_use_id": "concurrent-" + str(i)})
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(record, range(12)))
        state = self.store.load(learning.round_name(self.event), {})
        self.assertEqual(state["shell_calls"], 12)
        self.assertEqual(state["failed_calls"], 12)
        self.assertEqual(self.store.load("lessons.json", []), [])


if __name__ == "__main__":
    unittest.main()
