from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class _ReleaseApiHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *args: object) -> None:
        return

    @property
    def state(self) -> dict[str, object]:
        return self.server.state  # type: ignore[attr-defined]

    def _json(self, status: int, payload: object) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length", "0")))

    def do_GET(self) -> None:
        path = urllib.parse.urlsplit(self.path).path
        if path.endswith("/releases/tags/v0.1.0-rc.16"):
            if self.state.get("existing_release"):
                self._json(200, {"id": 99, "tag_name": "v0.1.0-rc.16"})
                return
            self._json(404, {"message": "Not Found"})
            return
        if path.endswith("/git/ref/tags/v0.1.0-rc.16"):
            if self.state.get("existing_tag"):
                self._json(200, {"ref": "refs/tags/v0.1.0-rc.16"})
                return
            self._json(404, {"message": "Not Found"})
            return
        if path.endswith("/releases/42") and self.state.get("created"):
            assets = []
            for name, payload in self.state["assets"].items():  # type: ignore[union-attr]
                assets.append(
                    {
                        "name": name,
                        "size": len(payload),
                        "digest": "sha256:" + hashlib.sha256(payload).hexdigest(),
                    }
                )
            self._json(
                200,
                {
                    "id": 42,
                    "tag_name": "v0.1.0-rc.16",
                    "target_commitish": "abc123",
                    "draft": self.state.get("draft", True),
                    "prerelease": True,
                    "assets": assets,
                    "html_url": "https://example.invalid/release/42",
                },
            )
            return
        self._json(404, {"message": "Not Found"})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path.endswith("/releases"):
            payload = json.loads(self._read_body())
            self.state["created"] = True
            self.state["draft"] = payload["draft"]
            self.state["create_payload"] = payload
            port = self.server.server_address[1]
            self._json(
                201,
                {
                    "id": 42,
                    "upload_url": f"http://127.0.0.1:{port}/uploads/42/assets{{?name,label}}",
                    "html_url": "https://example.invalid/release/42",
                },
            )
            return
        if parsed.path == "/uploads/42/assets":
            name = urllib.parse.parse_qs(parsed.query)["name"][0]
            uploads = self.state.setdefault("upload_attempts", [])
            uploads.append(name)  # type: ignore[union-attr]
            if self.state.get("fail_second_upload") and len(uploads) == 2:  # type: ignore[arg-type]
                self._read_body()
                self._json(500, {"message": "simulated upload failure"})
                return
            payload = self._read_body()
            self.state["assets"][name] = payload  # type: ignore[index]
            self._json(201, {"name": name, "size": len(payload)})
            return
        self._json(404, {"message": "Not Found"})

    def do_PATCH(self) -> None:
        if urllib.parse.urlsplit(self.path).path.endswith("/releases/42"):
            payload = json.loads(self._read_body())
            self.state["draft"] = payload["draft"]
            self._json(
                200,
                {
                    "id": 42,
                    "tag_name": "v0.1.0-rc.16",
                    "target_commitish": "abc123",
                    "draft": False,
                    "prerelease": True,
                    "html_url": "https://example.invalid/release/42",
                },
            )
            return
        self._json(404, {"message": "Not Found"})

    def do_DELETE(self) -> None:
        path = urllib.parse.urlsplit(self.path).path
        if path.endswith("/releases/42"):
            self.state["release_deleted"] = True
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path.endswith("/git/refs/tags/v0.1.0-rc.16"):
            self.state["tag_deleted"] = True
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self._json(404, {"message": "Not Found"})


class PublishMacOSReleaseTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(temporary_directory.cleanup)
        self.root = Path(temporary_directory.name)
        self.archive = self.root / "funasr-runtime-darwin-arm64-0.1.0-rc.16.tar.gz"
        self.manifest = self.root / "funasr-release-manifest-darwin-arm64.json"
        self.archive.write_bytes(b"signed-runtime")
        self.manifest.write_bytes(b'{"version":"0.1.0-rc.16"}\n')
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _ReleaseApiHandler)
        self.server.state = {"assets": {}}  # type: ignore[attr-defined]
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    @property
    def state(self) -> dict[str, object]:
        return self.server.state  # type: ignore[attr-defined]

    def _run(self) -> subprocess.CompletedProcess[str]:
        script = Path(__file__).parents[1] / "publish_macos_release.py"
        environment = os.environ.copy()
        environment["GITHUB_TOKEN"] = "test-token"
        return subprocess.run(
            [
                sys.executable,
                str(script),
                "--repository",
                "owner/repository",
                "--tag",
                "v0.1.0-rc.16",
                "--commit",
                "abc123",
                "--archive",
                str(self.archive),
                "--manifest",
                str(self.manifest),
                "--api-base",
                f"http://127.0.0.1:{self.server.server_address[1]}",
            ],
            capture_output=True,
            text=True,
            env=environment,
            timeout=15,
        )

    def test_creates_verifies_and_publishes_exact_two_assets(self) -> None:
        result = self._run()

        self.assertEqual(result.returncode, 0, result.stderr)
        create_payload = self.state["create_payload"]
        self.assertEqual(create_payload["tag_name"], "v0.1.0-rc.16")  # type: ignore[index]
        self.assertEqual(create_payload["target_commitish"], "abc123")  # type: ignore[index]
        self.assertIs(create_payload["draft"], True)  # type: ignore[index]
        self.assertIs(create_payload["prerelease"], True)  # type: ignore[index]
        self.assertEqual(
            set(self.state["assets"]),  # type: ignore[arg-type]
            {self.archive.name, self.manifest.name},
        )
        self.assertIs(self.state["draft"], False)
        self.assertNotIn("test-token", result.stdout + result.stderr)

    def test_failed_upload_removes_only_new_draft_and_tag(self) -> None:
        self.state["fail_second_upload"] = True

        result = self._run()

        self.assertNotEqual(result.returncode, 0)
        self.assertIs(self.state.get("release_deleted"), True)
        self.assertIs(self.state.get("tag_deleted"), True)
        self.assertNotIn("test-token", result.stdout + result.stderr)

    def test_existing_release_is_never_overwritten_or_deleted(self) -> None:
        self.state["existing_release"] = True

        result = self._run()

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("release already exists", result.stderr)
        self.assertNotIn("created", self.state)
        self.assertNotIn("release_deleted", self.state)
        self.assertNotIn("tag_deleted", self.state)

    def test_existing_tag_is_never_overwritten_or_deleted(self) -> None:
        self.state["existing_tag"] = True

        result = self._run()

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("release tag already exists", result.stderr)
        self.assertNotIn("created", self.state)
        self.assertNotIn("release_deleted", self.state)
        self.assertNotIn("tag_deleted", self.state)


if __name__ == "__main__":
    unittest.main()
