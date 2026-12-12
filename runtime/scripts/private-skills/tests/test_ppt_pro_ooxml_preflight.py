# Boundary: PPT Pro deterministic OOXML preflight regression tests; owns malicious ZIP fixtures only.

from __future__ import annotations

import io
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


ENGINE = Path(__file__).resolve().parents[3] / "skills" / "catalyst-ppt-pro" / "scripts" / "presentation_engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from ooxml_preflight import (  # noqa: E402
    MAX_COMPRESSION_RATIO,
    MAX_ENTRY_COUNT,
    MAX_ENTRY_SIZE,
    MAX_TOTAL_SIZE,
    OOXML_PRECHECK_VERSION,
    OoxmlPreflightError,
    preflight_ooxml,
    validate_zip_infos,
)


class OoxmlPreflightTests(unittest.TestCase):
    def test_contract_limits_are_versioned_and_exact(self) -> None:
        self.assertEqual(OOXML_PRECHECK_VERSION, "OOXML_PRECHECK_V1")
        self.assertEqual(MAX_ENTRY_COUNT, 10_000)
        self.assertEqual(MAX_ENTRY_SIZE, 256 * 1024 * 1024)
        self.assertEqual(MAX_TOTAL_SIZE, 1024 * 1024 * 1024)
        self.assertEqual(MAX_COMPRESSION_RATIO, 200)

    def test_metadata_rejects_count_single_total_ratio_paths_and_symlinks(self) -> None:
        normal = self._info("ppt/presentation.xml", 1, 1)
        with self.assertRaises(OoxmlPreflightError):
            validate_zip_infos([normal] * (MAX_ENTRY_COUNT + 1))
        with self.assertRaises(OoxmlPreflightError):
            validate_zip_infos([self._info("large.bin", MAX_ENTRY_SIZE + 1, MAX_ENTRY_SIZE + 1)])
        with self.assertRaises(OoxmlPreflightError):
            validate_zip_infos(
                [
                    self._info("a.bin", MAX_TOTAL_SIZE // 2 + 1, MAX_TOTAL_SIZE // 2 + 1),
                    self._info("b.bin", MAX_TOTAL_SIZE // 2 + 1, MAX_TOTAL_SIZE // 2 + 1),
                ]
            )
        with self.assertRaises(OoxmlPreflightError):
            validate_zip_infos([self._info("ratio.bin", 201, 1)])
        for unsafe in ["../escape.xml", "/absolute.xml", "C:/drive.xml", "ppt\\slide.xml"]:
            with self.subTest(unsafe=unsafe), self.assertRaises(OoxmlPreflightError):
                validate_zip_infos([self._info(unsafe, 1, 1)])
        symlink = self._info("ppt/media/link", 1, 1)
        symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
        with self.assertRaises(OoxmlPreflightError):
            validate_zip_infos([symlink])

    def test_full_preflight_streams_every_entry_and_rejects_a_real_bomb(self) -> None:
        package = io.BytesIO()
        with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", "<Types/>")
            archive.writestr("ppt/presentation.xml", "<p:presentation/>")
            archive.writestr("ppt/media/bomb.bin", b"\0" * (2 * 1024 * 1024))
        with self.assertRaises(OoxmlPreflightError):
            preflight_ooxml(package.getvalue(), require_powerpoint=True)

    def test_full_preflight_rejects_payload_that_disagrees_with_central_directory(self) -> None:
        marker = b"OOXML-CORRUPTION-MARKER"
        package = io.BytesIO()
        with zipfile.ZipFile(package, "w", zipfile.ZIP_STORED) as archive:
            archive.writestr("[Content_Types].xml", "<Types/>")
            archive.writestr("ppt/presentation.xml", "<p:presentation/>")
            archive.writestr("ppt/media/payload.bin", marker)
        corrupted = bytearray(package.getvalue())
        offset = corrupted.index(marker)
        corrupted[offset] ^= 0xFF
        with self.assertRaises(OoxmlPreflightError):
            preflight_ooxml(bytes(corrupted), require_powerpoint=True)

    def test_cache_does_not_downgrade_a_later_powerpoint_validation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            package = Path(raw) / "fragment.zip"
            with zipfile.ZipFile(package, "w", zipfile.ZIP_STORED) as archive:
                archive.writestr("ppt/theme/theme1.xml", "<a:theme/>")

            preflight_ooxml(package, require_powerpoint=False)
            with self.assertRaises(OoxmlPreflightError):
                preflight_ooxml(package, require_powerpoint=True)

    @staticmethod
    def _info(name: str, size: int, compressed: int) -> zipfile.ZipInfo:
        info = zipfile.ZipInfo(name)
        # ZipInfo rewrites the host separator during construction on Windows.
        # Restore the exact central-directory name for this metadata validator.
        info.filename = name
        info.file_size = size
        info.compress_size = compressed
        return info


if __name__ == "__main__":
    unittest.main()
