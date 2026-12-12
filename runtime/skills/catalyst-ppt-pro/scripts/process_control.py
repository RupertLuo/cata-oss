#!/usr/bin/env python3
"""Run deterministic external tools with category-specific hard deadlines.

Boundary: shared PPT Pro deterministic process infrastructure. It owns process
deadlines, termination, and timeout evidence only. It does not choose content,
quality policy, workflow routes, or Catalyst product/runtime state.
"""

from __future__ import annotations

import codecs
import hashlib
import io
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import threading
import time
from typing import Callable, Mapping, Sequence

try:
    from scripts.presentation_engine.atomic_publish import write_json_atomically
except ModuleNotFoundError:  # direct script routers expose the scripts directory itself
    from presentation_engine.atomic_publish import write_json_atomically


TIMEOUT_SCHEMA = "catalyst.ppt-process-timeout.v1"
OUTPUT_LIMIT_SCHEMA = "catalyst.ppt-process-output-limit.v1"
DEADLINE_SECONDS: dict[str, float] = {
    "utility": 30.0,
    "validator": 120.0,
    "office": 180.0,
    "conversion": 240.0,
    "render": 300.0,
    "export": 600.0,
}
TERMINATE_GRACE_SECONDS = 5.0
FINAL_REAP_SECONDS = 5.0
DEFAULT_OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024
OUTPUT_CHUNK_SIZE = 64 * 1024
OUTPUT_QUEUE_CHUNKS = 32


class ProcessDeadlineExceeded(RuntimeError):
    """Typed failure raised only after the child has been reaped."""

    def __init__(
        self,
        *,
        category: str,
        deadline_seconds: float,
        command_fingerprint: str,
        receipt: Path | None,
    ) -> None:
        self.category = category
        self.deadline_seconds = deadline_seconds
        self.command_fingerprint = command_fingerprint
        self.receipt = receipt
        receipt_text = f"; receipt={receipt}" if receipt is not None else ""
        super().__init__(
            f"{category} process exceeded {deadline_seconds:g}s deadline"
            f"; command_fingerprint={command_fingerprint}{receipt_text}"
        )


class ProcessOutputLimitExceeded(RuntimeError):
    """Typed failure raised after an over-producing process tree is reaped."""

    def __init__(
        self,
        *,
        category: str,
        limit_bytes: int,
        observed_bytes: int,
        command_fingerprint: str,
        receipt: Path | None,
    ) -> None:
        self.category = category
        self.limit_bytes = limit_bytes
        self.observed_bytes = observed_bytes
        self.command_fingerprint = command_fingerprint
        self.receipt = receipt
        receipt_text = f"; receipt={receipt}" if receipt is not None else ""
        super().__init__(
            f"{category} process output exceeded {limit_bytes} bytes"
            f"; observed_bytes={observed_bytes}"
            f"; command_fingerprint={command_fingerprint}{receipt_text}"
        )


def deadline_seconds(category: str, override: float | None = None) -> float:
    if category not in DEADLINE_SECONDS:
        raise ValueError(f"unsupported process deadline category: {category}")
    value = DEADLINE_SECONDS[category] if override is None else float(override)
    if value <= 0:
        raise ValueError("process deadline must be positive")
    return value


def command_fingerprint(command: Sequence[str]) -> str:
    encoded = json.dumps(list(command), ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def infer_project_receipt_dir(
    command: Sequence[str],
    cwd: Path | str | None,
) -> Path | None:
    candidates: list[Path] = []
    if cwd is not None:
        candidates.append(Path(cwd).expanduser().resolve())
    for value in command:
        if not value or value.startswith("-"):
            continue
        try:
            candidates.append(Path(value).expanduser().resolve())
        except (OSError, RuntimeError):
            continue
    for candidate in candidates:
        current = candidate if candidate.is_dir() else candidate.parent
        for root in (current, *list(current.parents)[:5]):
            if (root / "analysis").is_dir():
                return root / "analysis" / "process-timeouts"
    return None


def _write_timeout_receipt(
    receipt_dir: Path | None,
    *,
    label: str,
    category: str,
    command: Sequence[str],
    deadline: float,
    started_at_ns: int,
    terminated: bool,
    killed: bool,
) -> Path | None:
    if receipt_dir is None:
        return None
    receipt_dir = receipt_dir.resolve()
    receipt_dir.mkdir(parents=True, exist_ok=True)
    fingerprint = command_fingerprint(command)
    safe_label = "".join(
        character if character.isalnum() or character in {"-", "_"} else "-"
        for character in label.strip().lower()
    ).strip("-") or "process"
    path = receipt_dir / f"{safe_label}-{fingerprint[:12]}.json"
    payload = {
        "schema": TIMEOUT_SCHEMA,
        "status": "timed-out",
        "label": label,
        "category": category,
        "deadline_seconds": deadline,
        "command_fingerprint": fingerprint,
        "argv": list(command),
        "started_at_ns": started_at_ns,
        "finished_at_ns": time.time_ns(),
        "terminated": terminated,
        "killed": killed,
    }
    write_json_atomically(path, payload)
    return path


def _write_output_limit_receipt(
    receipt_dir: Path | None,
    *,
    label: str,
    category: str,
    command: Sequence[str],
    limit_bytes: int,
    observed_bytes: int,
    started_at_ns: int,
    terminated: bool,
    killed: bool,
) -> Path | None:
    if receipt_dir is None:
        return None
    receipt_dir = receipt_dir.resolve()
    receipt_dir.mkdir(parents=True, exist_ok=True)
    fingerprint = command_fingerprint(command)
    safe_label = "".join(
        character if character.isalnum() or character in {"-", "_"} else "-"
        for character in label.strip().lower()
    ).strip("-") or "process"
    path = receipt_dir / f"{safe_label}-{fingerprint[:12]}-output-limit.json"
    write_json_atomically(
        path,
        {
            "schema": OUTPUT_LIMIT_SCHEMA,
            "status": "output-limit-exceeded",
            "label": label,
            "category": category,
            "limit_bytes": limit_bytes,
            "observed_bytes": observed_bytes,
            "command_fingerprint": fingerprint,
            "argv": list(command),
            "started_at_ns": started_at_ns,
            "finished_at_ns": time.time_ns(),
            "terminated": terminated,
            "killed": killed,
        },
    )
    return path


def _stop_and_reap(
    process: subprocess.Popen[str],
    *,
    consume_output: bool = True,
) -> tuple[bool, bool]:
    terminated = False
    killed = False
    try:
        if process.poll() is None or _process_tree_may_exist(process):
            terminated = _terminate_process_tree(process)
        if process.poll() is None:
            try:
                if consume_output:
                    process.communicate(timeout=TERMINATE_GRACE_SECONDS)
                else:
                    process.wait(timeout=TERMINATE_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                pass
        killed = _kill_process_tree(process)
        try:
            if consume_output:
                process.communicate(timeout=FINAL_REAP_SECONDS)
            else:
                process.wait(timeout=FINAL_REAP_SECONDS)
        except subprocess.TimeoutExpired:
            # The parent should always be waitable after the hard kill. Closing inherited pipes
            # keeps a misbehaving descendant from turning cleanup itself into an unbounded wait.
            if process.stdout is not None:
                process.stdout.close()
            if process.stderr is not None:
                process.stderr.close()
            process.wait(timeout=FINAL_REAP_SECONDS)
    finally:
        _close_windows_job(process)
    return terminated, killed


def _managed_popen(
    argv: Sequence[str],
    **kwargs: object,
) -> subprocess.Popen[str]:
    if os.name == "posix":
        kwargs["start_new_session"] = True
    elif os.name == "nt":
        creationflags = int(kwargs.pop("creationflags", 0))
        kwargs["creationflags"] = creationflags | subprocess.CREATE_NEW_PROCESS_GROUP
    process = subprocess.Popen(argv, **kwargs)  # type: ignore[arg-type]
    if os.name == "nt":
        try:
            process._catalyst_job = _WindowsJob(process)  # type: ignore[attr-defined]
        except BaseException:
            process.kill()
            process.wait(timeout=FINAL_REAP_SECONDS)
            raise
    return process


def _process_tree_may_exist(process: subprocess.Popen[str]) -> bool:
    if os.name == "posix":
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True
    if os.name == "nt":
        return getattr(process, "_catalyst_job", None) is not None
    return process.poll() is None


def _terminate_process_tree(process: subprocess.Popen[str]) -> bool:
    if os.name == "posix":
        try:
            os.killpg(process.pid, signal.SIGTERM)
            return True
        except ProcessLookupError:
            return False
    if os.name == "nt":
        try:
            process.send_signal(signal.CTRL_BREAK_EVENT)
        except (OSError, ValueError):
            if process.poll() is None:
                process.terminate()
        return True
    if process.poll() is None:
        process.terminate()
        terminated = True
    return terminated


def _kill_process_tree(process: subprocess.Popen[str]) -> bool:
    if os.name == "posix":
        try:
            os.killpg(process.pid, signal.SIGKILL)
            return True
        except ProcessLookupError:
            return False
    if os.name == "nt":
        job = getattr(process, "_catalyst_job", None)
        if job is not None:
            job.terminate()
            return True
    if process.poll() is None:
        process.kill()
        return True
    return False


def _close_windows_job(process: subprocess.Popen[str]) -> None:
    job = getattr(process, "_catalyst_job", None)
    if job is not None:
        job.close()
        process._catalyst_job = None  # type: ignore[attr-defined]


class _WindowsJob:
    """Minimal Job Object wrapper; imported only on Windows and owns no workflow policy."""

    def __init__(self, process: subprocess.Popen[str]) -> None:
        import ctypes
        from ctypes import wintypes

        class BasicLimitInformation(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class ExtendedLimitInformation(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimitInformation),
                ("IoInfo", IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        handle = kernel32.CreateJobObjectW(None, None)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimitInformation()
        limits.BasicLimitInformation.LimitFlags = 0x00002000
        if not kernel32.SetInformationJobObject(
            handle,
            9,
            ctypes.byref(limits),
            ctypes.sizeof(limits),
        ):
            kernel32.CloseHandle(handle)
            raise ctypes.WinError(ctypes.get_last_error())
        if not kernel32.AssignProcessToJobObject(handle, wintypes.HANDLE(process._handle)):
            kernel32.CloseHandle(handle)
            raise ctypes.WinError(ctypes.get_last_error())
        self._kernel32 = kernel32
        self._handle = handle

    def terminate(self) -> None:
        if self._handle and not self._kernel32.TerminateJobObject(self._handle, 1):
            import ctypes

            raise ctypes.WinError(ctypes.get_last_error())

    def close(self) -> None:
        if self._handle:
            self._kernel32.CloseHandle(self._handle)
            self._handle = None


def _deadline_error(
    process: subprocess.Popen[str],
    command: Sequence[str],
    *,
    category: str,
    deadline: float,
    label: str,
    receipt_dir: Path | None,
    started_at_ns: int,
    consume_output: bool = True,
) -> ProcessDeadlineExceeded:
    terminated, killed = _stop_and_reap(process, consume_output=consume_output)
    receipt = _write_timeout_receipt(
        receipt_dir,
        label=label,
        category=category,
        command=command,
        deadline=deadline,
        started_at_ns=started_at_ns,
        terminated=terminated,
        killed=killed,
    )
    return ProcessDeadlineExceeded(
        category=category,
        deadline_seconds=deadline,
        command_fingerprint=command_fingerprint(command),
        receipt=receipt,
    )


def _output_limit_error(
    process: subprocess.Popen[str],
    command: Sequence[str],
    *,
    category: str,
    label: str,
    receipt_dir: Path | None,
    started_at_ns: int,
    limit_bytes: int,
    observed_bytes: int,
) -> ProcessOutputLimitExceeded:
    terminated, killed = _stop_and_reap(process, consume_output=False)
    receipt = _write_output_limit_receipt(
        receipt_dir,
        label=label,
        category=category,
        command=command,
        limit_bytes=limit_bytes,
        observed_bytes=observed_bytes,
        started_at_ns=started_at_ns,
        terminated=terminated,
        killed=killed,
    )
    return ProcessOutputLimitExceeded(
        category=category,
        limit_bytes=limit_bytes,
        observed_bytes=observed_bytes,
        command_fingerprint=command_fingerprint(command),
        receipt=receipt,
    )


def _chunk_bytes(value: str | bytes) -> int:
    return len(value.encode("utf-8")) if isinstance(value, str) else len(value)


def _join_chunks(chunks: list[str | bytes], *, text_mode: bool) -> str | bytes:
    if not chunks:
        return "" if text_mode else b""
    if isinstance(chunks[0], bytes):
        return b"".join(item for item in chunks if isinstance(item, bytes))
    return "".join(item for item in chunks if isinstance(item, str))


def _communicate_bounded(
    process: subprocess.Popen[str],
    *,
    input_value: object,
    deadline: float,
    output_limit_bytes: int,
    command: Sequence[str],
    category: str,
    label: str,
    receipt_dir: Path | None,
    started_at_ns: int,
    text_mode: bool,
) -> tuple[object, object]:
    """Drain captured streams in fixed chunks without unbounded communicate buffers."""
    lock = threading.Lock()
    exceeded = threading.Event()
    observed_bytes = 0
    outputs: dict[str, list[str | bytes]] = {"stdout": [], "stderr": []}
    readers: list[threading.Thread] = []
    input_errors: list[BaseException] = []

    def read_stream(name: str, stream: object) -> None:
        nonlocal observed_bytes
        while True:
            chunk = stream.read(OUTPUT_CHUNK_SIZE)  # type: ignore[attr-defined]
            if not chunk:
                break
            chunk_size = _chunk_bytes(chunk)
            with lock:
                observed_bytes += chunk_size
                if observed_bytes > output_limit_bytes:
                    exceeded.set()
                else:
                    outputs[name].append(chunk)

    for name, stream in (("stdout", process.stdout), ("stderr", process.stderr)):
        if stream is None:
            continue
        reader = threading.Thread(
            target=read_stream,
            args=(name, stream),
            name=f"catalyst-{label}-{name}",
            daemon=True,
        )
        reader.start()
        readers.append(reader)

    input_writer: threading.Thread | None = None
    if process.stdin is not None:
        def write_input() -> None:
            try:
                if input_value is not None:
                    process.stdin.write(input_value)  # type: ignore[arg-type]
                    process.stdin.flush()
            except BrokenPipeError:
                pass
            except BaseException as exc:
                input_errors.append(exc)
            finally:
                process.stdin.close()

        input_writer = threading.Thread(
            target=write_input,
            name=f"catalyst-{label}-stdin",
            daemon=True,
        )
        input_writer.start()
    elif input_value is not None:
        raise ValueError("stdin must be PIPE when input is provided")

    started = time.monotonic()
    try:
        while process.poll() is None:
            if exceeded.wait(timeout=0.01):
                raise _output_limit_error(
                    process,
                    command,
                    category=category,
                    label=label,
                    receipt_dir=receipt_dir,
                    started_at_ns=started_at_ns,
                    limit_bytes=output_limit_bytes,
                    observed_bytes=observed_bytes,
                )
            if time.monotonic() - started >= deadline:
                raise _deadline_error(
                    process,
                    command,
                    category=category,
                    deadline=deadline,
                    label=label,
                    receipt_dir=receipt_dir,
                    started_at_ns=started_at_ns,
                    consume_output=False,
                )
        for reader in readers:
            reader.join(timeout=FINAL_REAP_SECONDS)
        if input_writer is not None:
            input_writer.join(timeout=FINAL_REAP_SECONDS)
        if exceeded.is_set():
            raise _output_limit_error(
                process,
                command,
                category=category,
                label=label,
                receipt_dir=receipt_dir,
                started_at_ns=started_at_ns,
                limit_bytes=output_limit_bytes,
                observed_bytes=observed_bytes,
            )
        if input_errors:
            raise input_errors[0]
    finally:
        for stream in (process.stdout, process.stderr):
            if stream is not None and not stream.closed:
                stream.close()
    return (
        _join_chunks(outputs["stdout"], text_mode=text_mode)
        if process.stdout is not None
        else None,
        _join_chunks(outputs["stderr"], text_mode=text_mode)
        if process.stderr is not None
        else None,
    )


def run(
    command: Sequence[str],
    *,
    category: str,
    label: str,
    receipt_dir: Path | None = None,
    timeout_seconds: float | None = None,
    output_limit_bytes: int = DEFAULT_OUTPUT_LIMIT_BYTES,
    **kwargs: object,
) -> subprocess.CompletedProcess[str]:
    """`subprocess.run`-compatible execution with a managed hard deadline."""
    argv = [str(item) for item in command]
    deadline = deadline_seconds(category, timeout_seconds)
    receipt_dir = receipt_dir or infer_project_receipt_dir(
        argv,
        kwargs.get("cwd") if isinstance(kwargs.get("cwd"), (str, Path)) else None,
    )
    check = bool(kwargs.pop("check", False))
    input_value = kwargs.pop("input", None)
    if input_value is not None:
        if kwargs.get("stdin") is not None:
            raise ValueError("stdin and input arguments may not both be used")
        kwargs["stdin"] = subprocess.PIPE
    capture_output = bool(kwargs.pop("capture_output", False))
    text_mode = bool(
        kwargs.get("text")
        or kwargs.get("universal_newlines")
        or kwargs.get("encoding")
        or kwargs.get("errors")
    )
    if output_limit_bytes <= 0:
        raise ValueError("output_limit_bytes must be positive")
    if capture_output:
        if kwargs.get("stdout") is not None or kwargs.get("stderr") is not None:
            raise ValueError("stdout/stderr cannot be used with capture_output")
        kwargs["stdout"] = subprocess.PIPE
        kwargs["stderr"] = subprocess.PIPE
    started_at_ns = time.time_ns()
    process = _managed_popen(argv, **kwargs)
    try:
        if process.stdout is not None or process.stderr is not None:
            stdout, stderr = _communicate_bounded(
                process,
                input_value=input_value,
                deadline=deadline,
                output_limit_bytes=output_limit_bytes,
                command=argv,
                category=category,
                label=label,
                receipt_dir=receipt_dir,
                started_at_ns=started_at_ns,
                text_mode=text_mode,
            )
        else:
            stdout, stderr = process.communicate(input=input_value, timeout=deadline)
    except subprocess.TimeoutExpired as exc:
        raise _deadline_error(
            process,
            argv,
            category=category,
            deadline=deadline,
            label=label,
            receipt_dir=receipt_dir,
            started_at_ns=started_at_ns,
        ) from exc
    except (ProcessDeadlineExceeded, ProcessOutputLimitExceeded):
        raise
    except BaseException:
        _stop_and_reap(process)
        raise
    _close_windows_job(process)
    completed = subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)
    if check:
        completed.check_returncode()
    return completed


def run_streaming(
    command: Sequence[str],
    *,
    category: str,
    label: str,
    receipt_dir: Path | None = None,
    timeout_seconds: float | None = None,
    output_limit_bytes: int = DEFAULT_OUTPUT_LIMIT_BYTES,
    heartbeat_seconds: float = 5.0,
    on_line: Callable[[str], None] | None = None,
    on_heartbeat: Callable[[float], None] | None = None,
    cwd: Path | str | None = None,
    env: Mapping[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Stream line output while enforcing one total wall-clock deadline."""
    argv = [str(item) for item in command]
    deadline = deadline_seconds(category, timeout_seconds)
    receipt_dir = receipt_dir or infer_project_receipt_dir(argv, cwd)
    started_at_ns = time.time_ns()
    started = time.monotonic()
    if output_limit_bytes <= 0:
        raise ValueError("output_limit_bytes must be positive")
    process = _managed_popen(
        argv,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
    )
    assert process.stdout is not None
    output: list[str] = []
    output_queue: queue.Queue[object] = queue.Queue(maxsize=OUTPUT_QUEUE_CHUNKS)
    output_complete = object()
    reader_stop = threading.Event()
    decoder = io.IncrementalNewlineDecoder(
        codecs.getincrementaldecoder("utf-8")("replace"),
        translate=True,
    )

    def read_output() -> None:
        try:
            while not reader_stop.is_set():
                # os.read returns currently available bytes instead of waiting for a newline
                # or a full TextIO buffer, so a noisy unterminated line is bounded promptly.
                chunk = os.read(process.stdout.fileno(), OUTPUT_CHUNK_SIZE)
                if not chunk:
                    break
                while not reader_stop.is_set():
                    try:
                        output_queue.put(chunk, timeout=0.05)
                        break
                    except queue.Full:
                        continue
        finally:
            while not reader_stop.is_set():
                try:
                    output_queue.put(output_complete, timeout=0.05)
                    break
                except queue.Full:
                    continue

    reader = threading.Thread(
        target=read_output,
        name=f"catalyst-{label}-output",
        daemon=True,
    )
    reader.start()
    observed_bytes = 0
    pending_line = ""
    try:
        while True:
            elapsed = time.monotonic() - started
            remaining = deadline - elapsed
            if remaining <= 0:
                raise _deadline_error(
                    process,
                    argv,
                    category=category,
                    deadline=deadline,
                    label=label,
                    receipt_dir=receipt_dir,
                    started_at_ns=started_at_ns,
                    consume_output=False,
                )
            wait_seconds = heartbeat_seconds
            if process.poll() is None:
                wait_seconds = min(heartbeat_seconds, max(remaining, 0.001))
            try:
                item = output_queue.get(timeout=wait_seconds)
            except queue.Empty:
                if process.poll() is None and on_heartbeat is not None:
                    on_heartbeat(time.monotonic() - started)
                continue
            if item is output_complete:
                pending_line += decoder.decode(b"", final=True)
                if pending_line:
                    output.append(pending_line)
                    if on_line is not None:
                        on_line(pending_line)
                break
            if not isinstance(item, bytes):
                raise RuntimeError("stream reader returned a non-byte chunk")
            observed_bytes += len(item)
            if observed_bytes > output_limit_bytes:
                raise _output_limit_error(
                    process,
                    argv,
                    category=category,
                    label=label,
                    receipt_dir=receipt_dir,
                    started_at_ns=started_at_ns,
                    limit_bytes=output_limit_bytes,
                    observed_bytes=observed_bytes,
                )
            pending_line += decoder.decode(item, final=False)
            while "\n" in pending_line:
                line, pending_line = pending_line.split("\n", 1)
                line += "\n"
                output.append(line)
                if on_line is not None:
                    on_line(line)
    except (ProcessDeadlineExceeded, ProcessOutputLimitExceeded):
        raise
    except BaseException:
        _stop_and_reap(process, consume_output=False)
        raise
    finally:
        reader_stop.set()
        reader.join(timeout=TERMINATE_GRACE_SECONDS)
        process.stdout.close()
    returncode = process.wait()
    _close_windows_job(process)
    return subprocess.CompletedProcess(argv, returncode, "".join(output), None)
