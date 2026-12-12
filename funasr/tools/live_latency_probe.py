import argparse
import json
import pathlib
import socket
import subprocess
import threading
import time


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--root", required=True)
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()

    root = pathlib.Path(args.root)
    capture = root / "capture"
    root.mkdir(parents=True, exist_ok=False)
    log_path = root / "timeline.jsonl"
    origin_ns = time.perf_counter_ns()
    log_lock = threading.Lock()

    def record(kind: str, **fields) -> None:
        value = {
            "wallUnixMs": time.time_ns() // 1_000_000,
            "sinceStartMs": (time.perf_counter_ns() - origin_ns) // 1_000_000,
            "kind": kind,
            **fields,
        }
        with log_lock:
            with log_path.open("a", encoding="utf-8") as output:
                output.write(json.dumps(value, ensure_ascii=False) + "\n")

    command = [
        args.exe,
        "listen",
        "--device",
        "default",
        "--output",
        str(capture),
        "--config",
        args.config,
        "--no-speaker",
        "--jsonl-events",
        "--control-stdin",
    ]
    record("probe.started", command=command)
    process = subprocess.Popen(
        command,
        cwd=str(pathlib.Path(args.exe).parent),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    record("process.created", pid=process.pid)

    def stdout_reader() -> None:
        for line in process.stdout:
            line = line.rstrip("\r\n")
            try:
                record("funasr.stdout", event=json.loads(line))
            except json.JSONDecodeError:
                record("funasr.stdout.raw", line=line)

    def stderr_reader() -> None:
        for line in process.stderr:
            record("funasr.stderr", line=line.rstrip("\r\n"))

    def stop_server() -> None:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server.bind(("127.0.0.1", args.port))
            server.listen(1)
            record("control.listening", port=args.port)
            connection, _ = server.accept()
            with connection:
                value = connection.recv(64).decode("ascii", "replace").strip()
            record("control.received", value=value)
            if value == "STOP" and process.poll() is None:
                process.stdin.write('{"schema":1,"command":"stop"}\n')
                process.stdin.flush()
                record("control.stop_sent")

    threading.Thread(target=stdout_reader, daemon=True).start()
    threading.Thread(target=stderr_reader, daemon=True).start()
    threading.Thread(target=stop_server, daemon=True).start()

    previous_samples = -1
    previous_sidecar = False
    previous_session = False
    previous_segments_size = 0
    while process.poll() is None:
        session_path = capture / "session.json"
        sidecar_path = capture / "nano-sidecar.json"
        audio_path = capture / "audio.pcm"
        segments_path = capture / "segments.jsonl"
        if not previous_session and session_path.exists():
            previous_session = True
            record("backend.session_created")
        if not previous_sidecar and sidecar_path.exists():
            previous_sidecar = True
            record("sidecar.checkpoint_ready")
        samples = audio_path.stat().st_size // 2 if audio_path.exists() else 0
        if samples != previous_samples:
            previous_samples = samples
            record("audio.durable", endSample=samples, audioMs=samples * 1000 // 16000)
        if segments_path.exists():
            size = segments_path.stat().st_size
            if size != previous_segments_size:
                with segments_path.open("r", encoding="utf-8") as source:
                    source.seek(previous_segments_size)
                    for line in source:
                        if line.strip():
                            record("segment.persisted", segment=json.loads(line))
                previous_segments_size = size
        time.sleep(0.02)

    exit_code = process.wait()
    record("process.exited", exitCode=exit_code)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
