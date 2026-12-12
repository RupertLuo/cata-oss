"""Actual raster checks for review roster fidelity and aspect-preserving layout."""
from pathlib import Path
import sys
import tempfile
import unittest

from PIL import Image

ENGINE = Path(__file__).resolve().parents[3] / "skills/catalyst-ppt-pro/scripts/presentation_engine"
sys.path.insert(0, str(ENGINE))
from visual_review import build_contact_sheet


class ContactSheetTests(unittest.TestCase):
    def test_failure_keeps_its_slot_and_portrait_is_centered(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            portrait = root / "portrait.png"
            Image.new("RGB", (100, 200), "#123456").save(portrait)
            source = portrait.read_bytes()
            output = root / "sheet.png"
            build_contact_sheet([
                {"page": "P01.svg", "ok": False},
                {"page": "P02.svg", "ok": True, "path": str(portrait)},
            ], output)
            with Image.open(output) as rendered:
                self.assertEqual((960, 298), rendered.size)
                self.assertEqual((243, 244, 246), rendered.getpixel((10, 10)))
                self.assertEqual((255, 255, 255), rendered.getpixel((490, 50)))
                self.assertEqual((18, 52, 86), rendered.getpixel((720, 50)))
            self.assertEqual(source, portrait.read_bytes())

    def test_all_failed_is_visible_and_empty_is_absent(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "sheet.png"
            self.assertIsNone(build_contact_sheet([], output))
            self.assertFalse(output.exists())
            self.assertEqual(str(output), build_contact_sheet([{"page": "P01.svg", "ok": False}], output))
            self.assertTrue(output.is_file())


if __name__ == "__main__":
    unittest.main()
