"""Preview must select named TTC faces, not silently render every weight as regular."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTCollection, TTFont

ENGINE = Path(__file__).resolve().parents[3] / 'skills/catalyst-ppt-pro/scripts/presentation_engine'
sys.path.insert(0, str(ENGINE))
import font_support
from svg_to_pptx.pptx_package.preview_fonts import svg_to_drawing


def make_face(style, ink_width):
    builder = FontBuilder(1000, isTTF=True)
    builder.setupGlyphOrder(['.notdef', 'zhong'])
    builder.setupCharacterMap({0x4E2D: 'zhong', ord('A'): 'zhong'})
    empty = TTGlyphPen(None)
    pen = TTGlyphPen(None)
    pen.moveTo((50, 0))
    pen.lineTo((ink_width, 0))
    pen.lineTo((ink_width, 700))
    pen.lineTo((50, 700))
    pen.closePath()
    builder.setupGlyf({'.notdef': empty.glyph(), 'zhong': pen.glyph()})
    builder.setupHorizontalMetrics({'.notdef': (700, 0), 'zhong': (700, 0)})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    builder.setupNameTable({'familyName': 'Preview Test CJK', 'styleName': style,
                            'uniqueFontIdentifier': 'PreviewTest-' + style,
                            'fullName': 'Preview Test CJK ' + style,
                            'psName': 'PreviewTest-' + style})
    # Reproduce the observed Apple Kaiti metadata: all faces say weight 400.
    builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800,
                     usWinDescent=200, usWeightClass=400)
    builder.setupPost()
    builder.setupMaxp()
    return builder.font


class PreviewCollectionFontTests(unittest.TestCase):
    def test_numeric_latin_weight_selects_the_bold_face(self):
        from svglib.fonts import FontMap
        from svg_to_pptx.pptx_package.preview_fonts import GlyphAwareConverter
        converter = GlyphAwareConverter(font_map=FontMap())
        self.assertEqual('Helvetica', converter.convertFontFamily('Helvetica', '400'))
        self.assertEqual('Helvetica-Bold', converter.convertFontFamily('Helvetica', '700'))

    def test_named_bold_face_reaches_preview_and_keeps_regular_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            collection = TTCollection()
            collection.fonts = [make_face('Regular', 250), make_face('Bold', 600)]
            path = root / 'test.ttc'
            collection.save(path)
            collection.close()
            font_support.font_file.cache_clear()
            self.addCleanup(font_support.font_file.cache_clear)
            with patch.object(font_support, 'findfont', return_value=str(path)):
                regular, _ = font_support.font_file('Preview Test CJK', 'normal')
                bold, glyphs = font_support.font_file('Preview Test CJK', 700)
                self.assertEqual(str(path), regular)
                self.assertNotEqual(regular, bold)
                self.assertIn(0x4E2D, glyphs)
                with TTFont(bold) as face:
                    self.assertEqual('Bold', face['name'].getDebugName(2))
                    self.assertEqual(600, face['glyf']['zhong'].xMax)
                svg = root / 'page.svg'
                svg.write_text('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100">'
                               '<text x="5" y="30" font-family="Preview Test CJK" font-weight="400">中</text>'
                               '<text x="5" y="70" font-family="Preview Test CJK" font-weight="700">中</text>'
                               '<text x="50" y="30" font-family="Preview Test CJK" font-weight="400">A</text>'
                               '<text x="50" y="70" font-family="Preview Test CJK" font-weight="700">A</text></svg>')
                drawing = svg_to_drawing(svg)
                def text_faces(node):
                    result = [node.fontName] if hasattr(node, 'fontName') else []
                    for child in getattr(node, 'contents', []):
                        result.extend(text_faces(child))
                    return result
                faces = text_faces(drawing)
                self.assertEqual(4, len(faces))
                self.assertNotEqual(faces[0], faces[1])
                self.assertEqual(faces[:2], faces[2:])


if __name__ == '__main__':
    unittest.main()
