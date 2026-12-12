#!/usr/bin/env python3
"""Run the fixed base-research calculation and Chinese chart probe."""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import platform
import sys
from pathlib import Path


def fail(category: str, detail: str) -> int:
    print(json.dumps({"status": "FAIL", "category": category, "detail": detail}))
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True)
    parser.add_argument("--font", required=True)
    parser.add_argument("--bold-font")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        import numpy as np
        from matplotlib import ft2font, font_manager
        from PIL import Image
    except ImportError as exc:
        return fail("missing_package", str(exc))

    try:
        source = json.loads(Path(args.input).read_text(encoding="utf-8"))
        font_path = Path(args.font).resolve(strict=True)
        bold_path = Path(args.bold_font).resolve(strict=True) if args.bold_font else None
        output = Path(args.output).resolve()
        if platform.python_implementation() != "CPython" or not ((3, 11) <= sys.version_info[:2] < (3, 14)):
            return fail("incompatible_runtime", "CPython 3.11-3.13 is required")

        value = int(np.dot(np.array(source["series"]), np.array(source["weights"])))
        if value != source["expected_dot"]:
            return fail("broken_installation", f"NumPy returned {value}, expected {source['expected_dot']}")

        required_characters = set(source["title"] + "".join(source["labels"]))
        charmaps = ft2font.FT2Font(font_path).get_charmap()
        missing = sorted(character for character in required_characters if ord(character) not in charmaps)
        if missing:
            return fail("resource_invisible", f"font lacks fixed Chinese glyphs: {''.join(missing)}")
        if bold_path:
            bold_charmaps = ft2font.FT2Font(bold_path).get_charmap()
            missing = sorted(character for character in required_characters if ord(character) not in bold_charmaps)
            if missing:
                return fail("resource_invisible", f"bold font lacks fixed Chinese glyphs: {''.join(missing)}")

        font = font_manager.FontProperties(fname=font_path)
        output.parent.mkdir(parents=True, exist_ok=True)
        figure, axes = plt.subplots(figsize=(6.4, 4.0), dpi=120)
        axes.bar(source["labels"], source["series"], color="#2f6f8f")
        axes.set_title(source["title"], fontproperties=font)
        axes.set_ylabel("數值", fontproperties=font)
        axes.set_xticks(range(len(source["labels"])), source["labels"], fontproperties=font)
        axes.grid(axis="y", alpha=0.25)
        figure.tight_layout()
        figure.savefig(output)
        plt.close(figure)

        with Image.open(output) as image:
            image.load()
            rgb = image.convert("RGB")
            background = rgb.getpixel((0, 0))
            non_background = sum(pixel != background for pixel in rgb.getdata())
            image_result = {
                "format": image.format,
                "width": image.width,
                "height": image.height,
                "non_background_pixels": non_background,
            }
        if image_result["format"] != "PNG" or non_background < 1000:
            return fail("broken_installation", "Pillow reopened a blank or invalid chart")

        result = {
            "status": "PASS",
            "platform": {
                "os": platform.system(),
                "architecture": platform.machine(),
                "python": platform.python_version(),
            },
            "packages": {
                name: importlib.metadata.version(name)
                for name in ("numpy", "matplotlib", "Pillow")
            },
            "calculation": value,
            "expected_calculation": source["expected_dot"],
            "font": {
                "path": str(font_path),
                "postscript_name": ft2font.FT2Font(font_path).postscript_name,
                "family": ft2font.FT2Font(font_path).family_name,
                "style": ft2font.FT2Font(font_path).style_name,
                "face_index": 0,
            },
            "bold_font": ({
                "path": str(bold_path),
                "postscript_name": ft2font.FT2Font(bold_path).postscript_name,
                "family": ft2font.FT2Font(bold_path).family_name,
                "style": ft2font.FT2Font(bold_path).style_name,
                "face_index": 0,
            } if bold_path else None),
            "chart": str(output),
            "image": image_result,
        }
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except PermissionError as exc:
        return fail("permission", str(exc))
    except (OSError, TypeError, ValueError, KeyError, json.JSONDecodeError) as exc:
        return fail("broken_installation", str(exc))


if __name__ == "__main__":
    raise SystemExit(main())
