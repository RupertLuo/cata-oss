#!/usr/bin/env python3
"""Boundary: deterministic PPT Pro external-process deadline regressions."""

from __future__ import annotations

import ast
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts import process_control as PROCESS  # noqa: E402


def _pid_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


class ProcessDeadlineTest(unittest.TestCase):
    def _streaming_tree_command(self, pid_path: Path) -> list[str]:
        child_code = (
            "import os,signal,time;"
            "signal.signal(signal.SIGTERM, signal.SIG_IGN);"
            f"open({str(pid_path)!r},'w').write(str(os.getpid()));"
            "time.sleep(30)"
        )
        parent_code = (
            "import os,subprocess,sys,time;"
            f"subprocess.Popen([sys.executable,'-c',{child_code!r}],close_fds=True);"
            f"pid_path={str(pid_path)!r};"
            "exec(\"while not os.path.exists(pid_path):\\n time.sleep(0.01)\");"
            "print('ready',flush=True);time.sleep(30)"
        )
        return [sys.executable, "-c", parent_code]

    def _assert_pid_gone(self, pid: int) -> None:
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and _pid_exists(pid):
            time.sleep(0.02)
        self.assertFalse(_pid_exists(pid))

    @unittest.skipUnless(os.name == "posix", "POSIX process-group regression")
    def test_timeout_reaps_descendant_that_ignores_term(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            pid_path = Path(raw) / "descendant.pid"
            child_code = (
                "import os,signal,time;"
                "signal.signal(signal.SIGTERM, signal.SIG_IGN);"
                f"open({str(pid_path)!r},'w').write(str(os.getpid()));"
                "time.sleep(30)"
            )
            parent_code = (
                "import subprocess,sys,time;"
                f"subprocess.Popen([sys.executable,'-c',{child_code!r}],"
                "stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,close_fds=True);"
                "time.sleep(30)"
            )
            descendant_pid: int | None = None
            try:
                with self.assertRaises(PROCESS.ProcessDeadlineExceeded):
                    PROCESS.run(
                        [sys.executable, "-c", parent_code],
                        category="utility",
                        label="descendant-deadline-fixture",
                        timeout_seconds=0.25,
                        capture_output=True,
                        text=True,
                    )
                descendant_pid = int(pid_path.read_text(encoding="utf-8"))
                self._assert_pid_gone(descendant_pid)
            finally:
                if descendant_pid is not None and _pid_exists(descendant_pid):
                    os.kill(descendant_pid, signal.SIGKILL)

    @unittest.skipUnless(os.name == "posix", "POSIX process-group regression")
    def test_streaming_callback_exception_reaps_the_process_tree(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            pid_path = Path(raw) / "descendant.pid"
            with self.assertRaisesRegex(RuntimeError, "callback failed"):
                PROCESS.run_streaming(
                    self._streaming_tree_command(pid_path),
                    category="utility",
                    label="callback-failure-fixture",
                    timeout_seconds=5,
                    heartbeat_seconds=0.01,
                    on_line=lambda _line: (_ for _ in ()).throw(
                        RuntimeError("callback failed")
                    ),
                )
            self._assert_pid_gone(int(pid_path.read_text(encoding="utf-8")))

    @unittest.skipUnless(os.name == "posix", "POSIX process-group regression")
    def test_streaming_keyboard_interrupt_reaps_the_process_tree(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            pid_path = Path(raw) / "descendant.pid"
            with self.assertRaises(KeyboardInterrupt):
                PROCESS.run_streaming(
                    self._streaming_tree_command(pid_path),
                    category="utility",
                    label="keyboard-interrupt-fixture",
                    timeout_seconds=5,
                    heartbeat_seconds=0.01,
                    on_line=lambda _line: (_ for _ in ()).throw(KeyboardInterrupt()),
                )
            self._assert_pid_gone(int(pid_path.read_text(encoding="utf-8")))

    def test_explicit_utf8_decodes_json_under_cp936_locale(self) -> None:
        command = [
            sys.executable,
            "-c",
            (
                "import sys; "
                "sys.stdout.buffer.write("
                "'{\"name\":\"fuan_green_energy_0810 — Blank\"}'.encode('utf-8'))"
            ),
        ]
        with mock.patch("locale.getencoding", return_value="gbk"):
            result = PROCESS.run(
                command,
                category="utility",
                label="windows-utf8-json-fixture",
                capture_output=True,
                text=True,
                encoding="utf-8",
            )

        self.assertEqual(
            "fuan_green_energy_0810 — Blank",
            json.loads(result.stdout)["name"],
        )

    def test_streaming_process_captures_output_without_socket_selectors(self) -> None:
        lines: list[str] = []
        result = PROCESS.run_streaming(
            [sys.executable, "-c", "print('first'); print('second')"],
            category="utility",
            label="streaming-output-fixture",
            timeout_seconds=5,
            heartbeat_seconds=0.01,
            on_line=lines.append,
        )
        self.assertEqual(0, result.returncode)
        self.assertEqual("first\nsecond\n", result.stdout)
        self.assertEqual(["first\n", "second\n"], lines)

    def test_run_rejects_output_over_the_hard_capture_limit(self) -> None:
        with self.assertRaises(PROCESS.ProcessOutputLimitExceeded) as raised:
            PROCESS.run(
                [sys.executable, "-c", "import sys; sys.stdout.write('x' * 8192)"],
                category="utility",
                label="bounded-run-output",
                timeout_seconds=5,
                output_limit_bytes=1024,
                capture_output=True,
                text=True,
            )
        self.assertEqual(1024, raised.exception.limit_bytes)
        self.assertGreater(raised.exception.observed_bytes, 1024)

    def test_bounded_run_preserves_empty_binary_output_type(self) -> None:
        result = PROCESS.run(
            [sys.executable, "-c", "pass"],
            category="utility",
            label="bounded-empty-binary",
            timeout_seconds=5,
            capture_output=True,
        )
        self.assertEqual(b"", result.stdout)
        self.assertEqual(b"", result.stderr)

    def test_bounded_run_drains_output_while_feeding_stdin(self) -> None:
        payload = b"i" * (256 * 1024)
        result = PROCESS.run(
            [
                sys.executable,
                "-c",
                "import sys; sys.stdout.buffer.write(b'o'*262144); sys.stdout.flush(); sys.stdin.buffer.read()",
            ],
            category="utility",
            label="bounded-duplex-io",
            timeout_seconds=5,
            output_limit_bytes=512 * 1024,
            input=payload,
            stdout=subprocess.PIPE,
        )
        self.assertEqual(262144, len(result.stdout))

    def test_streaming_rejects_one_unbounded_line_and_reaps_the_tree(self) -> None:
        with self.assertRaises(PROCESS.ProcessOutputLimitExceeded):
            PROCESS.run_streaming(
                [
                    sys.executable,
                    "-c",
                    "import sys,time; sys.stdout.write('x' * 8192); sys.stdout.flush(); time.sleep(30)",
                ],
                category="utility",
                label="bounded-stream-output",
                timeout_seconds=5,
                heartbeat_seconds=0.01,
                output_limit_bytes=1024,
            )

    def test_timeout_terminates_child_and_writes_typed_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            receipt_dir = Path(raw)
            with self.assertRaises(PROCESS.ProcessDeadlineExceeded) as raised:
                PROCESS.run(
                    [sys.executable, "-c", "import time; time.sleep(30)"],
                    category="utility",
                    label="deadline-fixture",
                    receipt_dir=receipt_dir,
                    timeout_seconds=0.05,
                    capture_output=True,
                    text=True,
                )
            receipt = raised.exception.receipt
            self.assertIsNotNone(receipt)
            assert receipt is not None
            payload = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual(PROCESS.TIMEOUT_SCHEMA, payload["schema"])
            self.assertEqual("timed-out", payload["status"])
            self.assertEqual("utility", payload["category"])
            self.assertTrue(payload["terminated"] or payload["killed"])

    def test_streaming_timeout_has_one_total_deadline_and_typed_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            receipt_dir = Path(raw)
            with self.assertRaises(PROCESS.ProcessDeadlineExceeded) as raised:
                PROCESS.run_streaming(
                    [sys.executable, "-c", "import time; time.sleep(30)"],
                    category="render",
                    label="streaming-deadline-fixture",
                    receipt_dir=receipt_dir,
                    timeout_seconds=0.05,
                    heartbeat_seconds=0.01,
                )
            receipt = raised.exception.receipt
            self.assertIsNotNone(receipt)
            assert receipt is not None
            payload = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual("render", payload["category"])
            self.assertEqual(0.05, payload["deadline_seconds"])

    def test_every_managed_process_declares_category_and_label(self) -> None:
        violations: list[str] = []
        for path in sorted((SKILL_ROOT / "scripts").rglob("*.py")):
            if path.name == "process_control.py":
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                    continue
                if not (
                    isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "PROCESS"
                    and node.func.attr in {"run", "run_streaming"}
                ):
                    continue
                keywords = {item.arg for item in node.keywords}
                missing = {"category", "label"} - keywords
                if missing:
                    violations.append(
                        f"{path.relative_to(SKILL_ROOT)}:{node.lineno}:missing={sorted(missing)}"
                    )
        self.assertEqual([], violations)

    def test_revision_text_processes_declare_utf8(self) -> None:
        violations: list[str] = []
        revision_root = SKILL_ROOT / "scripts" / "revision"
        for path in sorted(revision_root.glob("*.py")):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                    continue
                if not (
                    isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "PROCESS"
                    and node.func.attr == "run"
                ):
                    continue
                keywords = {item.arg: item.value for item in node.keywords}
                text_value = keywords.get("text")
                if not (
                    isinstance(text_value, ast.Constant)
                    and text_value.value is True
                ):
                    continue
                encoding = keywords.get("encoding")
                if not (
                    isinstance(encoding, ast.Constant)
                    and encoding.value == "utf-8"
                ):
                    violations.append(
                        f"{path.relative_to(SKILL_ROOT)}:{node.lineno}:missing strict UTF-8"
                    )
                    continue
                errors = keywords.get("errors")
                if errors is not None and not (
                    isinstance(errors, ast.Constant)
                    and errors.value == "strict"
                ):
                    violations.append(
                        f"{path.relative_to(SKILL_ROOT)}:{node.lineno}:non-strict UTF-8"
                    )
        self.assertEqual([], violations)

    def test_skill_has_no_unmanaged_subprocess_calls(self) -> None:
        violations: list[str] = []
        process_control = SKILL_ROOT / "scripts" / "process_control.py"
        for path in sorted((SKILL_ROOT / "scripts").rglob("*.py")):
            if path == process_control:
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                    continue
                owner = node.func.value
                if (
                    isinstance(owner, ast.Name)
                    and owner.id == "subprocess"
                    and node.func.attr in {"run", "Popen", "call", "check_call", "check_output"}
                ):
                    violations.append(
                        f"{path.relative_to(SKILL_ROOT)}:{node.lineno}:{node.func.attr}"
                    )
        self.assertEqual([], violations)


if __name__ == "__main__":
    unittest.main()
