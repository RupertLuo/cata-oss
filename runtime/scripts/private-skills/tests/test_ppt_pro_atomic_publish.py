# Boundary: PPT Pro deterministic storage-failure regression tests; owns OS-boundary fault injection only.

from __future__ import annotations

import errno
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ENGINE = Path(__file__).resolve().parents[3] / "skills" / "catalyst-ppt-pro" / "scripts" / "presentation_engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from atomic_publish import (  # noqa: E402
    StorageCapacityError,
    publish_file_atomically,
    write_json_atomically,
)


class AtomicPublishTests(unittest.TestCase):
    def test_enospc_preserves_prior_output_cleans_staging_and_allows_retry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "candidate.pptx"
            destination = root / "deliverable.pptx"
            source.write_bytes(b"new-pptx")
            destination.write_bytes(b"prior-pptx")

            with patch("atomic_publish.os.replace", side_effect=OSError(errno.ENOSPC, "full")):
                with self.assertRaises(StorageCapacityError) as raised:
                    publish_file_atomically(source, destination)

            self.assertEqual(raised.exception.code, "ppt_pro_storage_full")
            self.assertEqual(destination.read_bytes(), b"prior-pptx")
            self.assertEqual(list(root.glob(".deliverable.pptx.*.part")), [])
            self.assertEqual(source.read_bytes(), b"new-pptx")

            publish_file_atomically(source, destination)
            self.assertEqual(destination.read_bytes(), b"new-pptx")
            self.assertEqual(list(root.glob(".deliverable.pptx.*.part")), [])

    def test_quota_exhaustion_is_the_same_typed_terminal_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "candidate.pptx"
            destination = root / "deliverable.pptx"
            source.write_bytes(b"new-pptx")

            quota_code = getattr(errno, "EDQUOT", 122)
            with patch("atomic_publish.os.replace", side_effect=OSError(quota_code, "quota")):
                with self.assertRaises(StorageCapacityError):
                    publish_file_atomically(source, destination)

            self.assertFalse(destination.exists())
            self.assertEqual(list(root.glob(".deliverable.pptx.*.part")), [])

    def test_atomic_json_enospc_preserves_prior_state_and_cleans_unique_staging(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            destination = root / "workflow_state.json"
            destination.write_text('{"generation": 1}\n', encoding="utf-8")

            with patch("atomic_publish.os.replace", side_effect=OSError(errno.ENOSPC, "full")):
                with self.assertRaises(StorageCapacityError):
                    write_json_atomically(destination, {"generation": 2})

            self.assertEqual(
                {"generation": 1},
                __import__("json").loads(destination.read_text(encoding="utf-8")),
            )
            self.assertEqual(list(root.glob(".workflow_state.json.*.part")), [])

            write_json_atomically(destination, {"generation": 2})
            self.assertEqual(
                {"generation": 2},
                __import__("json").loads(destination.read_text(encoding="utf-8")),
            )


if __name__ == "__main__":
    unittest.main()
