#!/usr/bin/env python3
"""
Boundary: deterministic Skill-side visual-review renderer; renders local SVG artifacts for quality
inspection, but owns no Workbench UI, Core storage, App Server state, model calls, rubric decisions,
or financial presentation policy.

PPT Master - Visual Review Renderer

Renders project SVGs at their authoritative project canvas in the canonical
analysis/renders/ review surface. The pure renderer for the visual-review stage does not edit
SVGs or interpret the rubric. ``--export-pptx`` instead screenshots the
receipt-bound exported deck's first, middle, and last pages into
analysis/export-renders/ so conversion defects are reviewed before completion.

Backend: Catalyst-managed OfficeCLI by default. The packaged SVG-to-PNG and
legacy live-preview Playwright backends remain explicit compatibility options.

Usage:
    python3 scripts/visual_review.py <project_path>
    python3 scripts/visual_review.py <project_path> --pages 02 03
    python3 scripts/visual_review.py <project_path> --export-pptx
    python3 scripts/visual_review.py <project_path> --backend live-preview \
      --server-url http://localhost:5050

Exit codes (per references/visual-review.md §7):
    0 — all requested pages rendered
    2 — project or requested page is invalid
    3 — selected rendering backend is missing or unable to launch
    4 — one or more page-level render failures (details in stderr)

Output: JSON summary printed to stdout, PNGs and a contact sheet written to
<project>/analysis/renders/ or <project>/analysis/export-renders/.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import os
import shutil
import struct
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from xml.etree import ElementTree as ET
import zipfile
from contextlib import contextmanager
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR.parent) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR.parent))

import process_control as PROCESS  # noqa: E402

from console_encoding import configure_utf8_stdio
from ooxml_preflight import open_validated_ooxml
from slide_roster import discover_slide_svgs
from project_canvas import ProjectCanvas, resolve_project_canvas

configure_utf8_stdio()


# Histogram threshold: PNG counts as "all background" if a single quantized
# color bucket holds >= ALL_BG_THRESHOLD of pixels. Guards against blank
# renders without false-firing on legitimate sparse dark layouts.
ALL_BG_THRESHOLD = 0.99
EMU_PER_PX = 9525
REVIEW_LONG_EDGE = 1280
PML_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"


def review_raster_size(
    width_emu: int,
    height_emu: int,
    *,
    long_edge: int = REVIEW_LONG_EDGE,
) -> tuple[int, int]:
    """Scale an arbitrary legal slide size to a ratio-preserving review PNG."""
    if width_emu <= 0 or height_emu <= 0 or long_edge <= 0:
        raise ValueError("review raster dimensions must be positive")
    if width_emu >= height_emu:
        return long_edge, max(1, round(long_edge * height_emu / width_emu))
    return max(1, round(long_edge * width_emu / height_emu)), long_edge


def canvas_slide_size_emu(canvas: ProjectCanvas) -> tuple[int, int]:
    """Return the canvas's exact PPTX size, falling back to its 96-dpi pixels."""
    width = canvas.width_emu if canvas.width_emu is not None else canvas.width * EMU_PER_PX
    height = canvas.height_emu if canvas.height_emu is not None else canvas.height * EMU_PER_PX
    if width <= 0 or height <= 0:
        raise ValueError("project canvas dimensions must be positive")
    return width, height


def read_pptx_slide_size_emu(deck: Path) -> tuple[int, int]:
    """Read the receipt-bound PPTX numeric p:sldSz; enum labels are not authority."""
    with open_validated_ooxml(deck, require_powerpoint=True) as package:
        root = ET.fromstring(package.read("ppt/presentation.xml"))
    slide_size = root.find(f"{{{PML_NS}}}sldSz")
    if slide_size is None:
        raise ValueError("presentation.xml has no p:sldSz")
    try:
        width = int(slide_size.get("cx", ""))
        height = int(slide_size.get("cy", ""))
    except ValueError as exc:
        raise ValueError("presentation.xml has an invalid p:sldSz") from exc
    if width <= 0 or height <= 0:
        raise ValueError("presentation.xml p:sldSz must be positive")
    return width, height


def configure_review_deck_canvas(deck: Path, canvas: ProjectCanvas) -> None:
    """Set a temporary Office review deck to the project's native slide canvas."""
    width_emu, height_emu = canvas_slide_size_emu(canvas)
    with open_validated_ooxml(deck, require_powerpoint=True) as source:
        entries = [(info, source.read(info.filename)) for info in source.infolist()]
    replacement: bytes | None = None
    for info, payload in entries:
        if info.filename != "ppt/presentation.xml":
            continue
        root = ET.fromstring(payload)
        slide_size = root.find(f"{{{PML_NS}}}sldSz")
        if slide_size is None:
            raise ValueError("temporary review deck has no p:sldSz")
        slide_size.set("cx", str(width_emu))
        slide_size.set("cy", str(height_emu))
        slide_size.set("type", "custom")
        ET.register_namespace("p", PML_NS)
        replacement = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        break
    if replacement is None:
        raise ValueError("temporary review deck is missing presentation.xml")
    staged = deck.with_name(f".{deck.name}.{os.getpid()}.{time.time_ns()}.part")
    try:
        with zipfile.ZipFile(staged, "w") as target:
            for info, payload in entries:
                target.writestr(
                    info,
                    replacement if info.filename == "ppt/presentation.xml" else payload,
                )
        staged.replace(deck)
    finally:
        staged.unlink(missing_ok=True)


def png_dimensions(payload: bytes) -> tuple[int, int]:
    """Read canonical PNG IHDR dimensions without a renderer dependency."""
    if len(payload) < 24 or not payload.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RenderValidationError("renderer output is not a canonical PNG artifact")
    width, height = struct.unpack(">II", payload[16:24])
    if width <= 0 or height <= 0:
        raise RenderValidationError("renderer PNG dimensions must be positive")
    return width, height


def _safe_print(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_engine_renderer():
    """Load the optional packaged SVG renderer only for --backend engine."""
    native_library_dirs = [
        path
        for path in (Path("/opt/homebrew/lib"), Path("/usr/local/lib"))
        if path.is_dir()
    ]
    if native_library_dirs:
        existing_library_path = os.environ.get("DYLD_FALLBACK_LIBRARY_PATH", "")
        os.environ["DYLD_FALLBACK_LIBRARY_PATH"] = os.pathsep.join(
            [*(str(path) for path in native_library_dirs), existing_library_path]
        ).rstrip(os.pathsep)
    from svg_to_pptx.pptx_package.media import (  # noqa: PLC0415
        convert_svg_to_png,
        get_png_renderer_info,
    )

    return convert_svg_to_png, get_png_renderer_info


@contextmanager
def file_lock(lock_path: Path, timeout: float = 30.0):
    """POSIX advisory lock via fcntl. Falls back to lockless on Windows."""
    try:
        import fcntl
    except ImportError:
        yield
        return

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fp = open(lock_path, 'w')
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                fp.close()
                raise TimeoutError(f"render lock contended for {timeout}s at {lock_path}")
            time.sleep(0.1)
    try:
        fp.write(str(os.getpid()))
        fp.flush()
        yield
    finally:
        fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
        fp.close()
        try:
            lock_path.unlink()
        except FileNotFoundError:
            pass


def is_all_background(png_bytes: bytes) -> bool:
    """Histogram check: quantize each channel to 4 bits, count dominant bucket.
    Returns True only when the PNG is essentially monochrome (blank render)."""
    try:
        from PIL import Image
    except ImportError:
        # PIL not installed — skip this check; the visual rubric review will
        # re-validate visually.
        return False

    img = Image.open(io.BytesIO(png_bytes)).convert('RGB')
    get_pixels = getattr(img, "get_flattened_data", img.getdata)
    pixels = list(get_pixels())
    total = len(pixels)
    if total == 0:
        return True
    counts: dict[tuple[int, int, int], int] = {}
    for r, g, b in pixels:
        key = (r >> 4, g >> 4, b >> 4)
        counts[key] = counts.get(key, 0) + 1
    dominant = max(counts.values())
    return dominant / total >= ALL_BG_THRESHOLD


def fetch_slide_text(server_url: str, page_name: str, timeout: float = 5.0) -> int:
    """Probe that the server can return the slide. Returns content length.
    Used only for failure detection — the actual fetch happens inside the
    browser via fetch() so the response is parsed by JS, not Python."""
    url = f"{server_url.rstrip('/')}/api/slide/{urllib.parse.quote(page_name)}"
    req = urllib.request.Request(url, headers={'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read().decode('utf-8'))
    if 'content' not in payload:
        raise RuntimeError(f'unexpected response shape from {url}: {payload!r}')
    return len(payload['content'])


def render_pages(
    server_url: str,
    pages: list[str],
    preview_dir: Path,
    canvas: ProjectCanvas,
) -> list[dict]:
    """Render all requested pages in a single browser session.

    Each render: page.goto(server_url) anchors the base URL so the SVG's
    relative <image href="../images/..."> resolves against the server.
    Then fetch the slide via the server's /api/slide endpoint (which inlines
    <use data-icon> references) and inject it as the document body.
    """
    from playwright.sync_api import sync_playwright

    preview_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict] = []

    inject_js = """
async ({pageName, width, height}) => {
    const res = await fetch('/api/slide/' + encodeURIComponent(pageName) + '?_=' + Date.now());
    if (!res.ok) throw new Error('fetch /api/slide/' + pageName + ' returned ' + res.status);
    const data = await res.json();
    document.documentElement.innerHTML =
        '<head><style>html,body{margin:0;padding:0;background:#0E1116;overflow:hidden}'
        + ' svg{display:block;width:' + width + 'px;height:' + height + 'px}</style></head>'
        + '<body>' + data.content + '</body>';
    return { len: data.content.length };
}
"""

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            context = browser.new_context(
                viewport={'width': canvas.width, 'height': canvas.height}
            )
            for page_name in pages:
                rec: dict = {'page': page_name, 'ok': False}
                try:
                    fetch_slide_text(server_url, page_name)
                except urllib.error.URLError as e:
                    rec['error'] = f'server_unreachable: {e!r}'
                    records.append(rec)
                    continue
                except Exception as e:  # noqa: BLE001
                    rec['error'] = f'{type(e).__name__}: {e}'
                    records.append(rec)
                    continue

                stem = page_name[:-4] if page_name.endswith('.svg') else page_name
                out_path = preview_dir / f'{stem}.png'

                try:
                    pg = context.new_page()
                    pg.goto(server_url, wait_until='domcontentloaded')
                    pg.evaluate(
                        inject_js,
                        {
                            'pageName': page_name,
                            'width': canvas.width,
                            'height': canvas.height,
                        },
                    )
                    # Wait one frame so font/text shaping settles before capture.
                    pg.wait_for_timeout(100)
                    png_bytes = pg.screenshot(type='png', full_page=False)
                    pg.close()

                    out_path.write_bytes(png_bytes)
                    rec['ok'] = True
                    rec['path'] = str(out_path)
                    rec['bytes'] = len(png_bytes)
                    rec['all_background'] = is_all_background(png_bytes)
                except Exception as e:  # noqa: BLE001 — best-effort per-page
                    rec['error'] = f'{type(e).__name__}: {e}'
                records.append(rec)
        finally:
            browser.close()

    return records


def discover_pages(project_path: Path, requested: list[str] | None) -> list[str]:
    svg_dir = project_path / 'svg_output'
    if not svg_dir.is_dir():
        raise FileNotFoundError(f'no svg_output/ in {project_path}')
    all_svgs = [path.name for path in discover_slide_svgs(svg_dir)]
    if not requested:
        return all_svgs
    selected: list[str] = []
    for token in requested:
        match = next((n for n in all_svgs if n.startswith(token) or n == token), None)
        if match is None:
            raise ValueError(f'no SVG matches token {token!r} in {svg_dir}')
        selected.append(match)
    return selected


def sampled_export_pages(project_path: Path) -> list[str]:
    """Return the first, lower-middle, and last authored page without duplicates."""
    pages = discover_pages(project_path, None)
    if not pages:
        raise ValueError("cannot sample an empty slide roster")
    indices = (0, (len(pages) - 1) // 2, len(pages) - 1)
    return list(dict.fromkeys(pages[index] for index in indices))


def receipt_bound_export(project_path: Path) -> tuple[Path, str]:
    """Resolve and verify the exact PPTX named by current_export_receipt.json."""
    project_path = project_path.resolve()
    receipt_path = project_path / "exports" / "current_export_receipt.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"current export receipt is invalid: {exc}") from exc
    output = receipt.get("output") if isinstance(receipt, dict) else None
    if (
        not isinstance(receipt, dict)
        or receipt.get("schema") != "catalyst.pptx-export-receipt.v1"
        or receipt.get("status") != "passed"
        or not isinstance(output, dict)
    ):
        raise ValueError("current export receipt is not releasable")
    raw_path = output.get("path")
    expected_hash = output.get("sha256")
    if not isinstance(raw_path, str) or not isinstance(expected_hash, str):
        raise ValueError("current export receipt output binding is incomplete")
    deck = (project_path / raw_path).resolve()
    try:
        deck.relative_to(project_path.resolve())
    except ValueError as exc:
        raise ValueError("current export receipt output escapes the project") from exc
    if not deck.is_file() or deck.suffix.casefold() != ".pptx":
        raise ValueError(f"receipt-bound PPTX is missing: {deck}")
    actual_hash = sha256(deck)
    if actual_hash != expected_hash:
        raise ValueError("current export receipt output hash is stale")
    return deck, actual_hash


def prune_stale_render_pages(output_dir: Path, pages: list[str]) -> None:
    """Synchronize a full review surface after pages are removed or renumbered."""
    expected_pngs = {f"{Path(page).stem}.png" for page in pages}
    for path in output_dir.glob("P*.png"):
        if path.name not in expected_pngs:
            path.unlink()

    manifest_path = output_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    page_manifest = manifest.get("pages")
    if not isinstance(page_manifest, dict):
        return
    expected_pages = set(pages)
    stale = [page for page in page_manifest if page not in expected_pages]
    if not stale:
        return
    for page in stale:
        del page_manifest[page]
    temporary_manifest = manifest_path.with_suffix(".json.part")
    temporary_manifest.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary_manifest.replace(manifest_path)


def temporary_render_path(output: Path) -> Path:
    """Return a same-directory PNG staging path suitable for atomic publish."""
    return output.with_name(f".{output.stem}.{os.getpid()}.{time.time_ns()}.part.png")


class RenderValidationError(RuntimeError):
    """A staged renderer artifact is not a fully decodable PNG."""


class RenderGeometryError(RenderValidationError):
    """The renderer returned a decodable PNG on the wrong page canvas."""

    code = "renderer_canvas_mismatch"


class RenderPublishError(RuntimeError):
    """A valid render could not be atomically published to its canonical path."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.attempts: list[dict[str, object]] = []


def publish_render(
    staged: Path,
    output: Path,
    *,
    expected_size: tuple[int, int] | None = None,
) -> bytes:
    """Validate a staged PNG-shaped artifact and atomically publish it."""
    try:
        present = staged.is_file() and staged.stat().st_size > 0
    except OSError as exc:
        raise RenderValidationError("renderer PNG artifact cannot be inspected") from exc
    if not present:
        raise RenderValidationError(
            "renderer did not produce a non-empty PNG artifact"
        )
    try:
        payload = staged.read_bytes()
    except OSError as exc:
        raise RenderValidationError("renderer PNG artifact cannot be read") from exc
    if not payload.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RenderValidationError(
            "renderer output is not a canonical PNG artifact"
        )
    try:
        from PIL import Image

        with Image.open(io.BytesIO(payload)) as image:
            if image.format != "PNG":
                raise RenderValidationError(
                    "renderer output is not a canonical PNG artifact"
                )
            image.verify()
        with Image.open(io.BytesIO(payload)) as image:
            image.load()
    except RenderValidationError:
        raise
    except Exception as exc:
        raise RenderValidationError(
            "renderer output is not a decodable PNG artifact"
        ) from exc
    if expected_size is not None:
        actual_size = png_dimensions(payload)
        if actual_size != expected_size:
            raise RenderGeometryError(
                "renderer_canvas_mismatch: expected "
                f"{expected_size[0]}x{expected_size[1]}, actual "
                f"{actual_size[0]}x{actual_size[1]}"
            )
    output.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(3):
        try:
            staged.replace(output)
            break
        except PermissionError as exc:
            if attempt == 2:
                raise RenderPublishError(
                    f"cannot publish canonical PNG after 3 attempts: {output}"
                ) from exc
            time.sleep(0.05 * (2**attempt))
        except OSError as exc:
            raise RenderPublishError(f"cannot publish canonical PNG: {output}") from exc
    return payload


def render_pages_local(
    project_path: Path,
    pages: list[str],
    output_dir: Path,
    canvas: ProjectCanvas | None = None,
) -> list[dict]:
    canvas = canvas or resolve_project_canvas(project_path)
    convert_svg_to_png, _ = load_engine_renderer()
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        manifest = {"schema": "catalyst.render-review-surface.v1", "pages": {}}
    page_manifest = manifest.get("pages")
    if not isinstance(page_manifest, dict):
        page_manifest = {}
        manifest["pages"] = page_manifest
    records: list[dict] = []
    for page_name in pages:
        source = project_path / "svg_output" / page_name
        output = output_dir / f"{Path(page_name).stem}.png"
        record: dict = {"page": page_name, "ok": False}
        try:
            source_sha = sha256(source)
            cached = page_manifest.get(page_name)
            if (
                isinstance(cached, dict)
                and cached.get("source_sha256") == source_sha
                and output.is_file()
                and cached.get("render_sha256") == sha256(output)
            ):
                png_bytes = output.read_bytes()
                record.update(
                    {
                        "ok": True,
                        "reused": True,
                        "path": str(output),
                        "bytes": len(png_bytes),
                        "all_background": is_all_background(png_bytes),
                    }
                )
            else:
                staged = temporary_render_path(output)
                try:
                    converted = convert_svg_to_png(
                        source,
                        staged,
                        width=canvas.width,
                        height=canvas.height,
                    )
                    if not converted:
                        record["error"] = (
                            "presentation-engine SVG-to-PNG backend is unavailable"
                        )
                    else:
                        png_bytes = publish_render(staged, output)
                finally:
                    staged.unlink(missing_ok=True)
                if converted:
                    record.update(
                        {
                            "ok": True,
                            "path": str(output),
                            "bytes": len(png_bytes),
                            "all_background": is_all_background(png_bytes),
                        }
                    )
            if record.get("ok"):
                page_manifest[page_name] = {
                    "source": source.relative_to(project_path).as_posix(),
                    "source_sha256": source_sha,
                    "render": output.relative_to(project_path).as_posix(),
                    "render_sha256": sha256(output),
                }
        except Exception as exc:  # noqa: BLE001 - report every page independently
            record["error"] = f"{type(exc).__name__}: {exc}"
        records.append(record)
    temporary_manifest = manifest_path.with_suffix(".json.part")
    temporary_manifest.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary_manifest.replace(manifest_path)
    return records


class OfficeCliCommandError(RuntimeError):
    """OfficeCLI command failure with machine-readable process evidence."""

    def __init__(self, result: object) -> None:
        self.returncode = int(getattr(result, "returncode", 1))
        self.stdout = str(getattr(result, "stdout", "") or "")
        self.stderr = str(getattr(result, "stderr", "") or "")
        detail = (self.stderr or self.stdout).strip()
        super().__init__(detail or f"officecli exited with {self.returncode}")


def run_officecli(command: list[str], *, receipt_dir: Path) -> object:
    result = PROCESS.run(
        command,
        check=False,
        capture_output=True,
        text=True,
        category="office",
        label="visual-review-officecli",
        receipt_dir=receipt_dir,
        encoding="utf-8",
        errors="replace",
    )
    if result.returncode != 0:
        raise OfficeCliCommandError(result)
    return result


def officecli_render_modes(platform: str | None = None) -> tuple[str, ...]:
    """Return the deterministic OfficeCLI screenshot recovery order."""
    current = sys.platform if platform is None else platform
    if current.casefold().startswith("win"):
        return ("auto", "native", "html")
    return ("auto", "html")


class OfficeCliRenderError(RuntimeError):
    """All configured OfficeCLI screenshot modes failed."""

    def __init__(self, attempts: list[dict[str, object]]) -> None:
        self.attempts = attempts
        error_codes = {
            str(attempt.get("error_code"))
            for attempt in attempts
            if attempt.get("error_code")
        }
        self.error_code = (
            RenderGeometryError.code
            if RenderGeometryError.code in error_codes
            else "officecli_render_failed"
        )
        self.failure_scope = "infrastructure"
        failed = [attempt for attempt in attempts if attempt.get("status") == "failed"]
        details = "; ".join(
            f"{attempt['mode']}: {attempt.get('error', 'failed')}"
            for attempt in failed
        )
        super().__init__(f"officecli screenshot failed for all render modes: {details}")


def render_officecli_screenshot(
    officecli: str,
    deck: Path,
    page_number: int,
    output: Path,
    receipt_dir: Path,
    *,
    width: int = 1280,
    height: int = 720,
    modes: tuple[str, ...] | None = None,
    enforce_geometry: bool = False,
) -> tuple[bytes, str, list[dict[str, object]]]:
    """Render one page, retaining evidence for every attempted OfficeCLI mode."""
    attempts: list[dict[str, object]] = []
    for mode in modes or officecli_render_modes():
        staged = temporary_render_path(output)
        try:
            try:
                result = run_officecli(
                    [
                        officecli,
                        "view",
                        str(deck),
                        "screenshot",
                        "--page",
                        str(page_number),
                        "--screenshot-width",
                        str(width),
                        "--screenshot-height",
                        str(height),
                        "--render",
                        mode,
                        "-o",
                        str(staged),
                    ],
                    receipt_dir=receipt_dir,
                )
            except Exception as exc:  # noqa: BLE001 - preserve backend failure
                attempts.append(
                    {
                        "phase": "render",
                        "mode": mode,
                        "status": "failed",
                        "returncode": getattr(exc, "returncode", None),
                        "stdout": str(getattr(exc, "stdout", "") or ""),
                        "stderr": str(getattr(exc, "stderr", "") or ""),
                        "error": f"{type(exc).__name__}: {exc}",
                        "error_code": "officecli_render_failed",
                    }
                )
                continue
            returncode = int(getattr(result, "returncode", 0))
            attempts.append(
                {
                    "phase": "render",
                    "mode": mode,
                    "status": "passed",
                    "returncode": returncode,
                }
            )
            try:
                payload = publish_render(
                    staged,
                    output,
                    expected_size=(width, height) if enforce_geometry else None,
                )
            except RenderValidationError as exc:
                attempts.append(
                    {
                        "phase": "validate",
                        "mode": mode,
                        "status": "failed",
                        "returncode": returncode,
                        "error": f"{type(exc).__name__}: {exc}",
                        "error_code": getattr(exc, "code", "renderer_png_invalid"),
                    }
                )
                continue
            except RenderPublishError as exc:
                attempts.extend(
                    [
                        {
                            "phase": "validate",
                            "mode": mode,
                            "status": "passed",
                            "returncode": returncode,
                        },
                        {
                            "phase": "publish",
                            "mode": mode,
                            "status": "failed",
                            "returncode": returncode,
                            "error": f"{type(exc).__name__}: {exc}",
                        },
                    ]
                )
                exc.attempts = list(attempts)
                raise
            attempts.append(
                {
                    "phase": "validate",
                    "mode": mode,
                    "status": "passed",
                    "returncode": returncode,
                }
            )
            attempts.append(
                {
                    "phase": "publish",
                    "mode": mode,
                    "status": "passed",
                    "returncode": returncode,
                }
            )
            return payload, mode, attempts
        finally:
            staged.unlink(missing_ok=True)
    raise OfficeCliRenderError(attempts)


def officecli_render_smoke_test(officecli: str | None = None) -> dict[str, object]:
    """Exercise the same OfficeCLI screenshot path used by page authoring."""
    resolved = officecli or os.environ.get("OFFICECLI_BIN") or shutil.which("officecli")
    mode_order = list(officecli_render_modes())
    report: dict[str, object] = {
        "status": "blocked",
        "officecli": resolved,
        "mode_order": mode_order,
        "attempts": [],
    }
    if not resolved:
        report["error"] = "officecli executable is not available on PATH"
        return report
    try:
        with tempfile.TemporaryDirectory(
            prefix="officecli-doctor-",
            ignore_cleanup_errors=True,
        ) as raw:
            temporary = Path(raw)
            deck = temporary / "render-smoke.pptx"
            output = temporary / "render-smoke.png"
            receipt_dir = temporary / "process-timeouts"
            try:
                version_result = run_officecli(
                    [resolved, "--version"],
                    receipt_dir=receipt_dir,
                )
            except OfficeCliCommandError as exc:
                report["version_probe"] = {
                    "status": "failed",
                    "returncode": exc.returncode,
                    "stdout": exc.stdout,
                    "stderr": exc.stderr,
                }
                raise
            version = str(
                getattr(version_result, "stdout", "")
                or getattr(version_result, "stderr", "")
                or ""
            ).strip()
            if not version:
                report["version_probe"] = {
                    "status": "failed",
                    "returncode": int(getattr(version_result, "returncode", 0)),
                    "error": "officecli --version returned no version text",
                }
                raise RuntimeError("officecli --version returned no version text")
            report["officecli_version"] = version
            report["version_probe"] = {
                "status": "passed",
                "returncode": int(getattr(version_result, "returncode", 0)),
            }
            run_officecli(
                [resolved, "create", str(deck), "--type", "pptx", "--locale", "zh-CN"],
                receipt_dir=receipt_dir,
            )
            run_officecli(
                [
                    resolved,
                    "batch",
                    str(deck),
                    "--commands",
                    json.dumps(
                        [
                            {
                                "command": "add",
                                "parent": "/",
                                "type": "slide",
                                "props": {"background": "#FFFFFF"},
                            }
                        ],
                        ensure_ascii=False,
                    ),
                ],
                receipt_dir=receipt_dir,
            )
            _payload, render_mode, attempts = render_officecli_screenshot(
                resolved,
                deck,
                1,
                output,
                receipt_dir,
            )
            report.update(
                {
                    "status": "passed",
                    "render_mode": render_mode,
                    "attempts": attempts,
                }
            )
    except OfficeCliRenderError as exc:
        report["attempts"] = exc.attempts
        report["error"] = str(exc)
    except RenderPublishError as exc:
        report["attempts"] = exc.attempts
        report["error"] = f"{type(exc).__name__}: {exc}"
    except Exception as exc:  # noqa: BLE001 - Doctor must return typed evidence
        report["error"] = f"{type(exc).__name__}: {exc}"
    return report


def render_pages_officecli(
    project_path: Path,
    pages: list[str],
    output_dir: Path,
    canvas: ProjectCanvas | None = None,
) -> list[dict]:
    canvas = canvas or resolve_project_canvas(project_path)
    slide_width_emu, slide_height_emu = canvas_slide_size_emu(canvas)
    render_width, render_height = review_raster_size(
        slide_width_emu,
        slide_height_emu,
    )
    slide_size = {
        "width_emu": slide_width_emu,
        "height_emu": slide_height_emu,
    }
    render_size = {"width": render_width, "height": render_height}
    officecli = os.environ.get("OFFICECLI_BIN") or shutil.which("officecli")
    if not officecli:
        return [
            {"page": page, "ok": False, "error": "officecli is not available on PATH"}
            for page in pages
        ]
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        manifest = {}
    if (
        not isinstance(manifest, dict)
        or manifest.get("schema") != "catalyst.render-review-surface.v1"
        or manifest.get("slide_size") != slide_size
        or manifest.get("render_size") != render_size
    ):
        manifest = {
            "schema": "catalyst.render-review-surface.v1",
            "slide_size": slide_size,
            "render_size": render_size,
            "pages": {},
        }
    page_manifest = manifest.get("pages")
    if not isinstance(page_manifest, dict):
        page_manifest = {}
        manifest["pages"] = page_manifest

    records_by_page: dict[str, dict] = {}
    missing: list[str] = []
    for page_name in pages:
        source = project_path / "svg_output" / page_name
        output = output_dir / f"{Path(page_name).stem}.png"
        try:
            source_sha = sha256(source)
            cached = page_manifest.get(page_name)
            if (
                isinstance(cached, dict)
                and cached.get("source_sha256") == source_sha
                and output.is_file()
                and cached.get("render_sha256") == sha256(output)
            ):
                png_bytes = output.read_bytes()
                records_by_page[page_name] = {
                    "page": page_name,
                    "ok": True,
                    "reused": True,
                    "path": str(output),
                    "bytes": len(png_bytes),
                    "all_background": is_all_background(png_bytes),
                }
                if isinstance(cached.get("render_mode"), str):
                    records_by_page[page_name]["render_mode"] = cached["render_mode"]
                if isinstance(cached.get("render_attempts"), list):
                    records_by_page[page_name]["render_attempts"] = cached[
                        "render_attempts"
                    ]
            else:
                missing.append(page_name)
        except Exception as exc:  # noqa: BLE001 - retain per-page diagnostics
            records_by_page[page_name] = {
                "page": page_name,
                "ok": False,
                "error": f"{type(exc).__name__}: {exc}",
            }

    if missing:
        try:
            slide_width_in = slide_width_emu / 914400
            slide_height_in = slide_height_emu / 914400
            with tempfile.TemporaryDirectory(prefix="officecli-render-") as raw:
                temporary = Path(raw)
                deck = temporary / "review-surface.pptx"
                run_officecli(
                    [officecli, "create", str(deck), "--type", "pptx", "--locale", "zh-CN"],
                    receipt_dir=project_path / "analysis" / "process-timeouts",
                )
                configure_review_deck_canvas(deck, canvas)
                commands: list[dict] = []
                for index, page_name in enumerate(missing, start=1):
                    source = project_path / "svg_output" / page_name
                    commands.extend(
                        [
                            {
                                "command": "add",
                                "parent": "/",
                                "type": "slide",
                                "props": {"background": "#FFFFFF"},
                            },
                            {
                                "command": "add",
                                "parent": f"/slide[{index}]",
                                "type": "picture",
                                "props": {
                                    "src": str(source),
                                    "x": "0in",
                                    "y": "0in",
                                    "width": f"{slide_width_in:.6f}in",
                                    "height": f"{slide_height_in:.6f}in",
                                },
                            },
                        ]
                    )
                run_officecli(
                    [
                        officecli,
                        "batch",
                        str(deck),
                        "--commands",
                        json.dumps(commands, ensure_ascii=False),
                    ],
                    receipt_dir=project_path / "analysis" / "process-timeouts",
                )
                for index, page_name in enumerate(missing, start=1):
                    source = project_path / "svg_output" / page_name
                    output = output_dir / f"{Path(page_name).stem}.png"
                    try:
                        png_bytes, render_mode, render_attempts = (
                            render_officecli_screenshot(
                                officecli,
                                deck,
                                index,
                                output,
                                project_path / "analysis" / "process-timeouts",
                                width=render_width,
                                height=render_height,
                                enforce_geometry=True,
                            )
                        )
                        actual_width, actual_height = png_dimensions(png_bytes)
                        records_by_page[page_name] = {
                            "page": page_name,
                            "ok": True,
                            "path": str(output),
                            "bytes": len(png_bytes),
                            "all_background": is_all_background(png_bytes),
                            "render_mode": render_mode,
                            "render_attempts": render_attempts,
                            "render_size": {
                                "width": actual_width,
                                "height": actual_height,
                            },
                        }
                        page_manifest[page_name] = {
                            "source": source.relative_to(project_path).as_posix(),
                            "source_sha256": sha256(source),
                            "render": output.relative_to(project_path).as_posix(),
                            "render_sha256": sha256(output),
                            "render_mode": render_mode,
                            "render_attempts": render_attempts,
                            "render_size": {
                                "width": actual_width,
                                "height": actual_height,
                            },
                        }
                    except OfficeCliRenderError as exc:
                        records_by_page[page_name] = {
                            "page": page_name,
                            "ok": False,
                            "error": str(exc),
                            "render_attempts": exc.attempts,
                        }
                        page_manifest[page_name] = {
                            "status": "failed",
                            "source": source.relative_to(project_path).as_posix(),
                            "source_sha256": sha256(source),
                            "render_attempts": exc.attempts,
                            "error": str(exc),
                            "error_code": exc.error_code,
                            "failure_scope": exc.failure_scope,
                        }
                    except RenderPublishError as exc:
                        records_by_page[page_name] = {
                            "page": page_name,
                            "ok": False,
                            "error": f"{type(exc).__name__}: {exc}",
                            "render_attempts": exc.attempts,
                        }
                        page_manifest[page_name] = {
                            "status": "failed",
                            "source": source.relative_to(project_path).as_posix(),
                            "source_sha256": sha256(source),
                            "render_attempts": exc.attempts,
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    except Exception as exc:  # noqa: BLE001 - report every page
                        records_by_page[page_name] = {
                            "page": page_name,
                            "ok": False,
                            "error": f"{type(exc).__name__}: {exc}",
                        }
        except Exception as exc:  # noqa: BLE001 - deck setup failure affects missing pages
            for page_name in missing:
                records_by_page.setdefault(
                    page_name,
                    {
                        "page": page_name,
                        "ok": False,
                        "error": f"{type(exc).__name__}: {exc}",
                    },
                )

    temporary_manifest = manifest_path.with_suffix(".json.part")
    temporary_manifest.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary_manifest.replace(manifest_path)
    return [records_by_page[page_name] for page_name in pages]


def render_export_pages_officecli(
    project_path: Path,
    pages: list[str],
    output_dir: Path,
) -> list[dict]:
    """Screenshot sampled pages from the actual receipt-bound exported PPTX."""
    officecli = os.environ.get("OFFICECLI_BIN") or shutil.which("officecli")
    if not officecli:
        return [
            {"page": page, "ok": False, "error": "officecli is not available on PATH"}
            for page in pages
        ]
    try:
        deck, deck_sha = receipt_bound_export(project_path)
        slide_width_emu, slide_height_emu = read_pptx_slide_size_emu(deck)
        render_width, render_height = review_raster_size(
            slide_width_emu,
            slide_height_emu,
        )
    except ValueError as exc:
        return [{"page": page, "ok": False, "error": str(exc)} for page in pages]
    slide_size = {
        "width_emu": slide_width_emu,
        "height_emu": slide_height_emu,
    }
    render_size = {"width": render_width, "height": render_height}

    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        manifest = {}
    if (
        not isinstance(manifest, dict)
        or manifest.get("schema") != "catalyst.export-render-review-surface.v1"
        or manifest.get("pptx_sha256") != deck_sha
        or manifest.get("slide_size") != slide_size
        or manifest.get("render_size") != render_size
    ):
        manifest = {
            "schema": "catalyst.export-render-review-surface.v1",
            "pptx": deck.relative_to(project_path).as_posix(),
            "pptx_sha256": deck_sha,
            "sample_policy": "first-lower-middle-last",
            "slide_size": slide_size,
            "render_size": render_size,
            "pages": {},
        }
    page_manifest = manifest.get("pages")
    if not isinstance(page_manifest, dict):
        page_manifest = {}
        manifest["pages"] = page_manifest

    records: list[dict] = []
    for page_name in pages:
        output = output_dir / f"{Path(page_name).stem}.png"
        page_number = int(Path(page_name).stem.removeprefix("P"))
        cached = page_manifest.get(page_name)
        record: dict = {"page": page_name, "ok": False}
        try:
            if (
                isinstance(cached, dict)
                and cached.get("pptx_sha256") == deck_sha
                and cached.get("page_number") == page_number
                and cached.get("render_size") == render_size
                and output.is_file()
                and cached.get("render_sha256") == sha256(output)
            ):
                png_bytes = output.read_bytes()
                actual_width, actual_height = png_dimensions(png_bytes)
                if (actual_width, actual_height) != (render_width, render_height):
                    raise RenderGeometryError(
                        "renderer_canvas_mismatch: cached export render expected "
                        f"{render_width}x{render_height}, actual "
                        f"{actual_width}x{actual_height}"
                    )
                record.update({
                    "ok": True,
                    "reused": True,
                    "path": str(output),
                    "bytes": len(png_bytes),
                    "all_background": is_all_background(png_bytes),
                    "render_size": {
                        "width": actual_width,
                        "height": actual_height,
                    },
                })
                if isinstance(cached.get("render_mode"), str):
                    record["render_mode"] = cached["render_mode"]
                if isinstance(cached.get("render_attempts"), list):
                    record["render_attempts"] = cached["render_attempts"]
            else:
                png_bytes, render_mode, render_attempts = render_officecli_screenshot(
                    officecli,
                    deck,
                    page_number,
                    output,
                    project_path / "analysis" / "process-timeouts",
                    width=render_width,
                    height=render_height,
                    enforce_geometry=True,
                )
                actual_width, actual_height = png_dimensions(png_bytes)
                record.update({
                    "ok": True,
                    "path": str(output),
                    "bytes": len(png_bytes),
                    "all_background": is_all_background(png_bytes),
                    "render_mode": render_mode,
                    "render_attempts": render_attempts,
                    "render_size": {
                        "width": actual_width,
                        "height": actual_height,
                    },
                })
                page_manifest[page_name] = {
                    "pptx_sha256": deck_sha,
                    "page_number": page_number,
                    "render": output.relative_to(project_path).as_posix(),
                    "render_sha256": sha256(output),
                    "render_mode": render_mode,
                    "render_attempts": render_attempts,
                    "render_size": {
                        "width": actual_width,
                        "height": actual_height,
                    },
                }
        except OfficeCliRenderError as exc:
            record["error"] = str(exc)
            record["render_attempts"] = exc.attempts
            record["error_code"] = exc.error_code
            record["failure_scope"] = exc.failure_scope
            page_manifest[page_name] = {
                "status": "failed",
                "pptx_sha256": deck_sha,
                "page_number": page_number,
                "render_attempts": exc.attempts,
                "error": str(exc),
                "error_code": exc.error_code,
                "failure_scope": exc.failure_scope,
                "render_size": render_size,
            }
        except RenderPublishError as exc:
            record["error"] = f"{type(exc).__name__}: {exc}"
            record["render_attempts"] = exc.attempts
            page_manifest[page_name] = {
                "status": "failed",
                "pptx_sha256": deck_sha,
                "page_number": page_number,
                "render_attempts": exc.attempts,
                "error": f"{type(exc).__name__}: {exc}",
                "error_code": "renderer_publish_failed",
                "failure_scope": "infrastructure",
                "render_size": render_size,
            }
        except RenderGeometryError as exc:
            record["error"] = str(exc)
            record["error_code"] = exc.code
            record["failure_scope"] = "infrastructure"
            page_manifest[page_name] = {
                "status": "failed",
                "pptx_sha256": deck_sha,
                "page_number": page_number,
                "error": str(exc),
                "error_code": exc.code,
                "failure_scope": "infrastructure",
                "render_size": render_size,
            }
        except Exception as exc:  # noqa: BLE001 - retain per-page diagnostics
            record["error"] = f"{type(exc).__name__}: {exc}"
        records.append(record)

    temporary_manifest = manifest_path.with_suffix(".json.part")
    temporary_manifest.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary_manifest.replace(manifest_path)
    return records


def build_contact_sheet(records: list[dict], output: Path) -> str | None:
    successful = [record for record in records if record.get("ok")]
    if not successful:
        return None
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    columns = max(1, math.ceil(math.sqrt(len(successful))))
    rows = math.ceil(len(successful) / columns)
    thumb_width = 480
    thumb_height = 270
    label_height = 28
    sheet = Image.new(
        "RGB",
        (columns * thumb_width, rows * (thumb_height + label_height)),
        "white",
    )
    draw = ImageDraw.Draw(sheet)
    for index, record in enumerate(successful):
        row, column = divmod(index, columns)
        x = column * thumb_width
        y = row * (thumb_height + label_height)
        with Image.open(str(record["path"])) as rendered:
            thumb = rendered.convert("RGB")
            thumb.thumbnail((thumb_width, thumb_height))
            sheet.paste(thumb, (x, y))
        draw.text((x + 8, y + thumb_height + 5), str(record["page"]), fill="black")
    output.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output, format="PNG")
    return str(output)


def check_server(server_url: str) -> None:
    """Probe server liveness via /api/slides. Raises RuntimeError if down."""
    url = f"{server_url.rstrip('/')}/api/slides"
    try:
        with urllib.request.urlopen(url, timeout=3.0) as resp:
            if resp.status != 200:
                raise RuntimeError(f'{url} returned HTTP {resp.status}')
    except urllib.error.URLError as e:
        raise RuntimeError(f'live-preview server not reachable at {server_url}: {e}')


def main() -> int:
    parser = argparse.ArgumentParser(
        description='Render project SVGs to PNGs for visual review.',
    )
    parser.add_argument('project_path', help='Path to project directory (contains svg_output/)')
    parser.add_argument(
        '--pages', nargs='+', default=None,
        help='Page tokens to render (default: all SVGs in svg_output/). '
             "Accepts '02', '02_three_steps', or '02_three_steps.svg'.",
    )
    parser.add_argument(
        '--backend', choices=('officecli', 'engine', 'live-preview'), default='officecli',
        help='Rendering backend. Default officecli uses Catalyst managed Office rendering.',
    )
    parser.add_argument(
        '--export-pptx',
        action='store_true',
        help=(
            'Screenshot the actual receipt-bound exported PPTX instead of SVGs. '
            'Defaults to the first, lower-middle, and last pages and requires officecli.'
        ),
    )
    parser.add_argument(
        '--server-url', default='http://localhost:5050',
        help='Live-preview server URL, used only with --backend live-preview.',
    )
    parser.add_argument(
        '--lock-timeout', type=float, default=30.0,
        help='Seconds to wait for render lock (default: 30)',
    )
    args = parser.parse_args()

    project_path = Path(args.project_path).resolve()
    if not project_path.is_dir():
        _safe_print(f'project path not found: {project_path}')
        return 2

    if args.export_pptx and args.backend != 'officecli':
        _safe_print('--export-pptx requires --backend officecli')
        return 2

    try:
        canvas = resolve_project_canvas(project_path)
    except ValueError as exc:
        _safe_print(str(exc))
        return 2

    try:
        pages = (
            discover_pages(project_path, args.pages)
            if args.pages is not None
            else (
                sampled_export_pages(project_path)
                if args.export_pptx
                else discover_pages(project_path, None)
            )
        )
    except (FileNotFoundError, ValueError) as e:
        _safe_print(str(e))
        return 2

    output_dir = project_path / 'analysis' / (
        'export-renders' if args.export_pptx else 'renders'
    )
    lock_path = output_dir / '.render.lock'

    with file_lock(lock_path, timeout=args.lock_timeout):
        if args.pages is None:
            output_dir.mkdir(parents=True, exist_ok=True)
            prune_stale_render_pages(output_dir, pages)
        if args.export_pptx:
            records = render_export_pages_officecli(project_path, pages, output_dir)
        elif args.backend == 'live-preview':
            try:
                from playwright.sync_api import sync_playwright  # noqa: F401
                check_server(args.server_url)
                records = render_pages(args.server_url, pages, output_dir, canvas)
            except Exception as e:  # noqa: BLE001 — selected backend failure
                _safe_print(f'live-preview backend failed: {type(e).__name__}: {e}')
                return 3
        elif args.backend == 'engine':
            records = render_pages_local(project_path, pages, output_dir, canvas)
        else:
            records = render_pages_officecli(project_path, pages, output_dir, canvas)

        contact_records = [
            {"page": path.with_suffix(".svg").name, "ok": True, "path": str(path)}
            for path in sorted(output_dir.glob("P*.png"))
        ]
        contact_sheet = build_contact_sheet(
            contact_records,
            output_dir / 'contact-sheet.png',
        )

    for rec in records:
        if not rec['ok']:
            _safe_print(f"[FAIL] {rec['page']}: {rec.get('error')}")
        elif rec.get('all_background'):
            _safe_print(f"[WARN] {rec['page']}: PNG rendered but is all-background")

    summary = {
        'project': str(project_path),
        'backend': 'officecli-export' if args.export_pptx else args.backend,
        'renderer': (
            load_engine_renderer()[1]()[0]
            if args.backend == 'engine'
            else (
                'playwright'
                if args.backend == 'live-preview'
                else ('officecli-export' if args.export_pptx else 'officecli')
            )
        ),
        'output_dir': str(output_dir),
        'contact_sheet': contact_sheet,
        'rendered': sum(1 for r in records if r['ok']),
        'failed': sum(1 for r in records if not r['ok']),
        'all_background': sum(1 for r in records if r.get('all_background')),
        'pages': records,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))

    if summary['failed']:
        return 4
    return 0


if __name__ == '__main__':
    sys.exit(main())
