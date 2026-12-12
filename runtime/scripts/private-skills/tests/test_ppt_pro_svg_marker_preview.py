"""Keep native SVG arrow support distinct from the selected PNG backend."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'skills/catalyst-ppt-pro/scripts/presentation_engine'))
from svg_to_pptx.pptx_package import media


class MarkerPreviewTests(unittest.TestCase):
    def test_svglib_rejects_used_markers_but_accepts_explicit_heads(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'arrow.svg'
            with mock.patch.object(media, 'PNG_RENDERER', 'svglib'):
                for attribute in ('marker-start="url(#arrow)"', 'marker-end="url(#arrow)"', 'style="marker-end: url(\'#arrow\')"'):
                    path.write_text(f'<svg xmlns="http://www.w3.org/2000/svg"><line x1="0" y1="0" x2="20" y2="0" {attribute}/></svg>')
                    self.assertTrue(media.svg_rendering_issues(path))
                path.write_text('<svg xmlns="http://www.w3.org/2000/svg"><line x1="0" y1="5" x2="20" y2="5"/><path d="M15,0 L20,5 L15,10 Z" fill="#000000"/></svg>')
                self.assertEqual([], media.svg_rendering_issues(path))

    def test_cairo_keeps_native_marker_support(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'arrow.svg'
            path.write_text('<svg xmlns="http://www.w3.org/2000/svg"><line marker-end="url(#arrow)"/></svg>')
            with mock.patch.object(media, 'PNG_RENDERER', 'cairosvg'):
                self.assertEqual([], media.svg_rendering_issues(path))
