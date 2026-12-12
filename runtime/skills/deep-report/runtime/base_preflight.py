"""Base runtime and host-capability checks for the public Pipeline."""

from __future__ import annotations

import json
import os
import platform
import site
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


FONT_NAME = "SourceHanSerifTC-Regular.otf"
FONT_POSTSCRIPT_NAME = "SourceHanSerifTC-Regular"
FONT_URL = (
    "https://raw.githubusercontent.com/adobe-fonts/source-han-serif/"
    "7889f11bf31170b5d092a083b357c8c8130f89e0/OTF/TraditionalChinese/"
    + FONT_NAME
)
FONT_BOLD_NAME = "SourceHanSerifTC-Bold.otf"
FONT_BOLD_POSTSCRIPT_NAME = "SourceHanSerifTC-Bold"
FONT_BOLD_URL = (
    "https://raw.githubusercontent.com/adobe-fonts/source-han-serif/"
    "7889f11bf31170b5d092a083b357c8c8130f89e0/OTF/TraditionalChinese/"
    + FONT_BOLD_NAME
)
FONT_LICENSE_NAME = "SourceHanSerifTC-OFL.txt"
FONT_LICENSE_URL = (
    "https://raw.githubusercontent.com/adobe-fonts/source-han-serif/"
    "7889f11bf31170b5d092a083b357c8c8130f89e0/LICENSE.txt"
)
PACKAGES = ("numpy==2.5.2", "matplotlib==3.11.1", "Pillow==12.3.0")
HOST_CHECKS = (
    "source_access",
    "image_inspection",
    "independent_contexts",
    "conditional_dependencies",
)
FAILURE_CATEGORIES = {
    "missing",
    "broken_installation",
    "permission",
    "credential",
    "unavailable",
    "resource_invisible",
}


class InstallFailure(RuntimeError):
    def __init__(self, category: str, detail: str) -> None:
        super().__init__(detail)
        self.category = category


def default_shared_root() -> Path:
    return Path(site.getuserbase()) / "academic-pipeline"


def _size(root: Path) -> int:
    if not root.exists():
        return 0
    return sum(path.stat().st_size for path in root.rglob("*") if path.is_file())


def _failure(category: str, detail: str, **extra: Any) -> dict[str, Any]:
    return {"status": "FAIL", "category": category, "detail": detail, **extra}


def _run(command: list[str], *, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=timeout,
    )


def _venv_python(root: Path) -> Path:
    return root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _install_failure(label: str, completed: subprocess.CompletedProcess[str]) -> InstallFailure:
    detail = (completed.stderr or completed.stdout or f"{label} failed").strip()
    lowered = detail.lower()
    if any(
        marker in lowered
        for marker in ("permission denied", "access is denied", "operation not permitted")
    ):
        category = "permission"
    elif any(marker in lowered for marker in ("401", "403", "unauthorized", "authentication")):
        category = "credential"
    elif any(
        marker in lowered
        for marker in (
            "connection", "network is unreachable", "proxyerror", "timed out",
            "name resolution", "no matching distribution found", "could not find a version",
        )
    ):
        category = "unavailable"
    else:
        category = "broken_installation"
    return InstallFailure(category, f"{label} failed: {detail}")


def _download_font_resource(target: Path, url: str) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "academic-pipeline-preflight/1"})
        with urllib.request.urlopen(request, timeout=60) as response, tempfile.NamedTemporaryFile(
            mode="wb", dir=target.parent, prefix=f".{target.name}.", delete=False
        ) as output:
            temporary = Path(output.name)
            while chunk := response.read(1024 * 1024):
                output.write(chunk)
        temporary.replace(target)
        return target.stat().st_size
    except PermissionError:
        raise
    except urllib.error.HTTPError as exc:
        if exc.code in {401, 403}:
            raise InstallFailure("credential", f"font download was denied: HTTP {exc.code}") from exc
        raise RuntimeError(f"font download failed: {exc}") from exc
    except (OSError, urllib.error.URLError) as exc:
        raise RuntimeError(f"font download failed: {exc}") from exc
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def _download_font(target: Path) -> int:
    return _download_font_resource(target, FONT_URL)


def _first_file(paths: list[Path]) -> Path | None:
    return next((path.resolve() for path in paths if path.is_file()), None)


def _default_font_paths(shared_root: Path) -> dict[str, dict[str, Path]]:
    shared = shared_root / "dependencies" / "fonts"
    local_fonts = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft/Windows/Fonts"
    roaming_fonts = Path(os.environ.get("APPDATA", "")) / "Microsoft/Windows/Fonts"
    windows_root = os.environ.get("WINDIR") or os.environ.get("SystemRoot")
    system_fonts = Path(windows_root) / "Fonts" if windows_root else None
    source_roots = [shared, local_fonts, roaming_fonts]
    if system_fonts:
        source_roots.append(system_fonts)
    regular_env = os.environ.get("REPORT_SOURCE_HAN_REGULAR")
    bold_env = os.environ.get("REPORT_SOURCE_HAN_BOLD")
    source_regular = _first_file(
        [*( [Path(regular_env)] if regular_env else []), *[root / FONT_NAME for root in source_roots]]
    )
    source_bold = _first_file(
        [*( [Path(bold_env)] if bold_env else []), *[root / FONT_BOLD_NAME for root in source_roots]]
    )
    return {
        "source_han_serif_tc": {
            **({"regular": source_regular} if source_regular else {}),
            **({"bold": source_bold} if source_bold else {}),
            "license": shared / FONT_LICENSE_NAME,
        },
        "simsun": (
            {"regular": system_fonts / "simsun.ttc"}
            if system_fonts and (system_fonts / "simsun.ttc").is_file() else {}
        ),
        "kaiti": (
            {"regular": system_fonts / "simkai.ttf"}
            if system_fonts and (system_fonts / "simkai.ttf").is_file() else {}
        ),
    }


def _font_candidates(
    shared_root: Path, font_value: str | None, font_bold_value: str | None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]], bool]:
    if font_value:
        regular = Path(font_value).resolve()
        if not regular.is_file():
            raise FileNotFoundError(regular)
        bold = Path(font_bold_value).resolve() if font_bold_value else None
        if bold is not None and not bold.is_file():
            raise FileNotFoundError(bold)
        source_han = regular.name == FONT_NAME
        if source_han and bold is None:
            sibling = regular.with_name(FONT_BOLD_NAME)
            bold = sibling.resolve() if sibling.is_file() else None
        return [{
            "id": "specified",
            "candidate": "specified font",
            "regular": str(regular),
            "bold": str(bold or regular),
            "bold_mode": "native" if bold else "synthetic",
            "synthetic_strength": None if bold else 2,
            "expected_family": "Source Han Serif TC" if source_han else None,
            "expected_regular_postscript": FONT_POSTSCRIPT_NAME if source_han else None,
            "expected_bold_postscript": FONT_BOLD_POSTSCRIPT_NAME if source_han else None,
            "word_family": "Source Han Serif TC" if source_han else None,
            "origin": "user_specified",
            "docx_embedding": "embedded" if source_han and bold else "renderer_visible",
            "license": ({
                "name": "SIL Open Font License 1.1",
                "path": str(regular.parent / FONT_LICENSE_NAME),
                "source": FONT_LICENSE_URL,
            } if source_han else {
                "name": "user-supplied font terms", "path": None, "source": None,
            }),
        }], [], True

    paths = _default_font_paths(shared_root)
    candidates: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []
    source = paths["source_han_serif_tc"]
    source_regular = source.get("regular")
    source_bold = source.get("bold")
    source_license = source.get("license")
    if (
        source_regular and source_bold and source_license
        and Path(source_regular).is_file() and Path(source_bold).is_file()
        and Path(source_license).is_file()
    ):
        candidates.append({
            "id": "source_han_serif_tc", "candidate": "Source Han Serif TC",
            "regular": str(Path(source["regular"]).resolve()),
            "bold": str(Path(source["bold"]).resolve()), "bold_mode": "native",
            "synthetic_strength": None, "expected_family": "Source Han Serif TC",
            "expected_regular_postscript": FONT_POSTSCRIPT_NAME,
            "expected_bold_postscript": FONT_BOLD_POSTSCRIPT_NAME,
            "word_family": "Source Han Serif TC", "origin": "existing",
            "docx_embedding": "embedded",
            "license": {
                "name": "SIL Open Font License 1.1",
                "path": str(Path(source_license).resolve()),
                "source": FONT_LICENSE_URL,
            },
        })
    elif any(
        value and Path(value).is_file()
        for value in (source_regular, source_bold, source_license)
    ):
        skipped.append({
            "candidate": "Source Han Serif TC",
            "reason": "existing static Regular/Bold pair or license is incomplete",
        })
    for key, family, word_family in (
        ("simsun", "SimSun", "SimSun"),
        ("kaiti", "KaiTi", "楷体"),
    ):
        regular = paths[key].get("regular")
        if regular:
            candidates.append({
                "id": key, "candidate": family, "regular": str(Path(regular).resolve()),
                "bold": str(Path(regular).resolve()), "bold_mode": "synthetic",
                "synthetic_strength": 2, "expected_family": family,
                "expected_regular_postscript": family,
                "expected_bold_postscript": None, "word_family": word_family,
                "origin": "system", "docx_embedding": "renderer_visible",
                "license": {"name": "Windows system font", "path": None, "source": None},
            })
    return candidates, skipped, False


def _validated_font(candidate: dict[str, Any], probe: dict[str, Any]) -> dict[str, Any]:
    regular = probe.get("font") or {}
    bold = probe.get("bold_font") or regular
    family = regular.get("family")
    style = str(regular.get("style", "")).casefold()
    expected_family = candidate.get("expected_family")
    if (
        not isinstance(family, str)
        or not family
        or "dengxian" in family.casefold()
        or "等线" in family
        or style != "regular"
        or (expected_family and family != expected_family)
        or (
            candidate.get("expected_regular_postscript")
            and regular.get("postscript_name") != candidate["expected_regular_postscript"]
        )
    ):
        raise ValueError(f"unexpected regular font identity: {family} {regular.get('style')}")
    if candidate["bold_mode"] == "native" and (
        bold.get("family") != family
        or str(bold.get("style", "")).casefold() != "bold"
        or (
            candidate.get("expected_bold_postscript")
            and bold.get("postscript_name") != candidate["expected_bold_postscript"]
        )
    ):
        raise ValueError(
            f"unexpected bold font identity: {bold.get('family')} {bold.get('style')}"
        )
    word_family = candidate.get("word_family") or (
        "楷体" if family == "KaiTi" else family
    )
    return {
        "candidate": candidate["candidate"],
        "family": family,
        "word_family": word_family,
        "regular": {**regular, "path": candidate["regular"]},
        "bold": {
            **bold,
            "path": candidate["bold"],
            "mode": candidate["bold_mode"],
            "synthetic_strength": candidate.get("synthetic_strength"),
        },
        "origin": candidate["origin"],
        "docx_embedding": candidate["docx_embedding"],
        "license": candidate["license"],
    }


def _select_font(
    python: Path, skill_root: Path, workspace: Path,
    candidates: list[dict[str, Any]], skipped: list[dict[str, str]], exact: bool,
) -> dict[str, Any]:
    failures = list(skipped)
    for index, candidate in enumerate(candidates):
        probe = _probe(
            python, skill_root, workspace, Path(candidate["regular"]),
            Path(candidate["bold"]) if candidate["bold_mode"] == "native" else None,
        )
        if probe.get("status") != "PASS":
            if probe.get("category") != "resource_invisible":
                return probe
            failures.append({
                "candidate": candidate["candidate"],
                "reason": probe.get("detail", "fixed chart probe failed"),
            })
            if exact:
                break
            continue
        try:
            selection = _validated_font(candidate, probe)
        except ValueError as exc:
            failures.append({"candidate": candidate["candidate"], "reason": str(exc)})
            if exact:
                break
            continue
        selection["skipped"] = failures
        return {
            **probe,
            "selection": selection,
            "font_context": {
                "exact": exact, "selected_index": index, "candidates": candidates,
                "skipped": failures,
            },
        }
    return _failure(
        "resource_invisible",
        "no existing font candidate passed the fixed Chinese chart and identity checks",
        skipped_candidates=failures,
    )


def retry_font_selection(
    *,
    workspace: Path,
    skill_root: Path,
    python_value: str,
    shared_root: Path,
    rejected_candidates: dict[str, str],
    install_missing: bool,
    network_access: bool = True,
) -> dict[str, Any]:
    shared_root = Path(shared_root).resolve()
    excluded = dict(rejected_candidates)
    downloaded = 0
    paths: list[str] = []
    for supply_attempted in (False, True):
        candidates, skipped, _ = _font_candidates(shared_root, None, None)
        skipped.extend(
            {"candidate": candidate, "reason": reason}
            for candidate, reason in excluded.items()
            if not any(row["candidate"] == candidate for row in skipped)
        )
        candidates = [
            candidate for candidate in candidates
            if candidate["candidate"] not in excluded
        ]
        probe = (
            _select_font(
                Path(python_value).resolve(), skill_root, workspace,
                candidates, skipped, False,
            )
            if candidates else _failure(
                "replacement_required",
                "no remaining default Chinese font candidate is available",
                skipped_candidates=skipped,
            )
        )
        if probe.get("status") == "PASS":
            break
        if (
            probe.get("category") not in {"replacement_required", "resource_invisible"}
            or supply_attempted
            or not install_missing
            or "Source Han Serif TC" in excluded
            or any(candidate["candidate"] == "Source Han Serif TC" for candidate in candidates)
        ):
            return probe
        failures = {
            row["candidate"]: row["reason"]
            for row in probe.get("skipped_candidates", [])
        }
        for candidate in candidates:
            excluded.setdefault(
                candidate["candidate"],
                failures.get(candidate["candidate"], "fixed chart probe failed"),
            )
        try:
            downloaded, paths = _supply_source_han(shared_root, network_access)
        except PermissionError as exc:
            return _failure("permission", str(exc))
        except InstallFailure as exc:
            return _failure(exc.category, str(exc))
        except (OSError, RuntimeError) as exc:
            return _failure("unavailable", str(exc))
    selection = probe["selection"]
    return {
        **probe,
        "supply": [{
            "dependency": f"{selection['family']} Chinese fonts",
            "action": "downloaded" if paths else "reused",
            "paths": sorted({
                selection["regular"]["path"], selection["bold"]["path"], *paths,
            }),
            "downloaded_bytes": downloaded,
        }],
        "costs": {"downloaded_bytes": downloaded, "expanded_bytes": downloaded},
    }


def _supply_source_han(shared_root: Path, network_access: bool) -> tuple[int, list[str]]:
    font_root = shared_root / "dependencies" / "fonts"
    resources = (
        (font_root / FONT_NAME, FONT_URL),
        (font_root / FONT_BOLD_NAME, FONT_BOLD_URL),
        (font_root / FONT_LICENSE_NAME, FONT_LICENSE_URL),
    )
    missing = [(path, url) for path, url in resources if not path.is_file()]
    if missing and not network_access:
        raise InstallFailure(
            "unavailable",
            "cached Source Han Serif TC static pair is incomplete and network access is disabled",
        )
    downloaded = 0
    paths: list[str] = []
    for path, url in missing:
        downloaded += _download_font_resource(path, url)
        paths.append(str(path.resolve()))
    return downloaded, paths


def _install_runtime(
    base_python: Path,
    shared_root: Path,
    packages: tuple[str, ...] = PACKAGES,
    network_access: bool = True,
) -> tuple[Path, dict[str, int | None]]:
    runtime_root = shared_root / "dependencies" / "python-runtime"
    dependencies_before = _size(runtime_root)
    python = _venv_python(runtime_root)
    if not python.is_file():
        runtime_root.parent.mkdir(parents=True, exist_ok=True)
        completed = _run([str(base_python), "-m", "venv", str(runtime_root)])
        if completed.returncode != 0:
            raise _install_failure("shared venv creation", completed)
    costs = _install_packages(python, shared_root, packages, network_access)
    costs["expanded_bytes"] = max(0, _size(runtime_root) - dependencies_before)
    return python, costs


def _install_packages(
    python: Path,
    shared_root: Path,
    packages: tuple[str, ...] = PACKAGES,
    network_access: bool = True,
) -> dict[str, int | None]:
    cache_root = shared_root / "cache" / "pip"
    try:
        cache_root.mkdir(parents=True, exist_ok=True)
        cache_before: int | None = _size(cache_root)
        if network_access:
            cache_arguments = ["--cache-dir", str(cache_root)]
            install_arguments: list[str] = []
        else:
            artifact_directories = sorted({
                str(path.parent.resolve()) for path in cache_root.rglob("*.whl")
            })
            if not artifact_directories:
                raise InstallFailure(
                    "unavailable",
                    "cached Python package artifacts are missing and network access is disabled",
                )
            cache_arguments = []
            install_arguments = ["--no-index"]
            for directory in artifact_directories:
                install_arguments.extend(("--find-links", directory))
    except InstallFailure:
        raise
    except OSError as exc:
        if not network_access:
            raise InstallFailure(
                "permission" if isinstance(exc, PermissionError) else "unavailable",
                f"shared Python package cache is unavailable: {exc}",
            ) from exc
        cache_before = None
        cache_arguments = []
        install_arguments = []
    completed = _run(
        [
            str(python), "-m", "pip", "--disable-pip-version-check", *cache_arguments,
            "install", *install_arguments, *packages,
        ],
        timeout=900,
    )
    if completed.returncode != 0:
        raise _install_failure("Python package install", completed)
    return {
        "downloaded_bytes": (
            None if cache_before is None else (
                0 if not network_access else max(0, _size(cache_root) - cache_before)
            )
        ),
        "expanded_bytes": None,
        "cache_bytes": None if cache_before is None else _size(cache_root),
    }


def _probe(
    python: Path, skill_root: Path, workspace: Path, font: Path,
    bold_font: Path | None = None,
) -> dict[str, Any]:
    try:
        completed = _run(
            [
                str(python),
                str(skill_root / "scripts" / "basic_research_probe.py"),
                "--input", str(skill_root / "assets" / "preflight" / "basic-research-input.json"),
                "--font", str(font),
                *(["--bold-font", str(bold_font)] if bold_font else []),
                "--output", str(workspace / "tmp" / "preflight" / "basic-research.png"),
            ]
        )
    except PermissionError as exc:
        return _failure("permission", str(exc))
    except (OSError, subprocess.TimeoutExpired) as exc:
        return _failure("unavailable", str(exc))
    try:
        result = json.loads(completed.stdout)
    except json.JSONDecodeError:
        result = _failure(
            "broken_installation", (completed.stderr or completed.stdout or "probe returned no JSON").strip()
        )
    if completed.returncode != 0 and result.get("status") == "PASS":
        return _failure("broken_installation", "probe reported PASS with a failing exit status")
    return result


def _workspace_probe(workspace: Path) -> dict[str, Any]:
    path = workspace / "tmp" / "preflight" / "file-read-write.txt"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("academic-pipeline-file-probe", encoding="utf-8")
        if path.read_text(encoding="utf-8") != "academic-pipeline-file-probe":
            return _failure("broken_installation", "workspace read/write round-trip changed bytes")
        path.unlink()
        return {"status": "PASS", "detail": "workspace write/read/delete succeeded"}
    except PermissionError as exc:
        return _failure("permission", str(exc))
    except OSError as exc:
        return _failure("unavailable", str(exc))


def _host_checks(path: Path, chart: Path) -> dict[str, Any]:
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
    except PermissionError as exc:
        return _failure("permission", f"host capability report is unreadable: {exc}")
    except (OSError, json.JSONDecodeError) as exc:
        return _failure("unavailable", f"host capability report is unavailable: {exc}")
    if not isinstance(report, dict):
        return _failure("unavailable", "host capability report must be a JSON object")
    checked: dict[str, Any] = {}
    for name in HOST_CHECKS:
        item = report.get(name)
        if not isinstance(item, dict) or not isinstance(item.get("detail"), str) or not item["detail"].strip():
            return _failure("unavailable", f"{name} did not return a callable result")
        if item.get("status") != "PASS":
            category = item.get("category", "unavailable")
            if category not in FAILURE_CATEGORIES:
                category = "unavailable"
            return _failure(category, f"{name}: {item['detail']}")
        evidence = item.get("evidence")
        if not isinstance(evidence, dict) or not evidence:
            return _failure("unavailable", f"{name} has no actual-call evidence")
        checked[name] = item
    source = checked["source_access"]["evidence"]
    if any(not isinstance(source.get(key), str) or not source[key] for key in ("query", "opened_url")):
        return _failure("unavailable", "source access did not record both the search and opened source")
    chart_value = checked["image_inspection"]["evidence"].get("chart")
    context_evidence = checked["independent_contexts"]["evidence"]
    contexts = context_evidence.get("context_ids")
    context_results = context_evidence.get("results")
    if not isinstance(chart_value, str) or not chart_value or Path(chart_value).resolve() != chart.resolve():
        return _failure("resource_invisible", "image inspection did not read the fixed chart")
    if (
        not isinstance(contexts, list)
        or len(contexts) < 2
        or any(not isinstance(context, str) or not context for context in contexts)
        or len(set(contexts)) != len(contexts)
    ):
        return _failure("unavailable", "independent contexts were not demonstrated by distinct context IDs")
    if (
        not isinstance(context_results, list)
        or len(context_results) != len(contexts)
        or any(
            not isinstance(result, dict)
            or not isinstance(result.get("context_id"), str)
            or not isinstance(result.get("result"), str)
            or not result["result"]
            for result in context_results
        )
        or {result["context_id"] for result in context_results} != set(contexts)
    ):
        return _failure("unavailable", "independent context IDs have no matching actual results")
    conditional = checked["conditional_dependencies"]["evidence"]
    applicable = conditional.get("applicable")
    conditional_results = conditional.get("results")
    if (
        not isinstance(applicable, list)
        or any(not isinstance(name, str) or not name for name in applicable)
        or len(set(applicable)) != len(applicable)
        or not isinstance(conditional_results, list)
        or any(
            not isinstance(result, dict)
            or result.get("name") not in applicable
            or result.get("status") != "PASS"
            or not isinstance(result.get("detail"), str)
            or not result["detail"]
            or not isinstance(result.get("evidence"), dict)
            or not result["evidence"]
            for result in conditional_results
        )
        or {result["name"] for result in conditional_results} != set(applicable)
    ):
        return _failure(
            "unavailable", "request-known conditional dependencies lack matching results"
        )
    return {"status": "PASS", "checks": checked}


def run_base_preflight(
    *,
    workspace: Path,
    skill_root: Path,
    python_value: str | None,
    font_value: str | None,
    shared_root_value: str | None,
    host_report_value: str | None,
    install_missing: bool,
    font_bold_value: str | None = None,
    network_access: bool = True,
) -> dict[str, Any]:
    if platform.system() not in {"Windows", "Darwin"}:
        return _failure(
            "unavailable",
            f"base Preflight supports only Windows and macOS; this host is {platform.system()}",
        )
    shared_root = Path(shared_root_value).resolve() if shared_root_value else default_shared_root().resolve()
    if shared_root == workspace or shared_root.is_relative_to(workspace) or shared_root.is_relative_to(skill_root):
        return _failure("unsafe_path", "shared dependencies must stay outside the task and Skill directories")
    shared_paths = {
        "root": str(shared_root),
        "dependencies": str(shared_root / "dependencies"),
        "cache": str(shared_root / "cache"),
    }
    workspace_check = _workspace_probe(workspace)
    if workspace_check["status"] != "PASS":
        return {**workspace_check, "shared_paths": shared_paths}

    supplied_paths = [Path(value).resolve() for value in (font_value, font_bold_value) if value]
    if any(path.is_relative_to(workspace) or path.is_relative_to(skill_root) for path in supplied_paths):
        return _failure("unsafe_path", "supplied fonts must stay outside the task and Skill directories")
    font_downloaded = 0
    font_download_paths: list[str] = []
    try:
        if font_value and Path(font_value).name == FONT_NAME:
            regular = Path(font_value).resolve()
            bold = Path(font_bold_value).resolve() if font_bold_value else regular.with_name(FONT_BOLD_NAME)
            license_path = regular.parent / FONT_LICENSE_NAME
            if not regular.is_file() or not bold.is_file() or not license_path.is_file():
                if not install_missing:
                    missing = next(
                        path for path in (regular, bold, license_path) if not path.is_file()
                    )
                    raise FileNotFoundError(missing)
                if not network_access:
                    raise InstallFailure(
                        "unavailable", "the specified Source Han static pair is incomplete and network access is disabled",
                    )
                for path, url in (
                    (regular, FONT_URL), (bold, FONT_BOLD_URL),
                    (license_path, FONT_LICENSE_URL),
                ):
                    if not path.is_file():
                        font_downloaded += _download_font_resource(path, url)
                        font_download_paths.append(str(path.resolve()))
            font_bold_value = str(bold)
        candidates, skipped_candidates, exact_font = _font_candidates(
            shared_root, font_value, font_bold_value,
        )
        if not candidates and not exact_font and install_missing:
            downloaded, paths = _supply_source_han(shared_root, network_access)
            font_downloaded += downloaded
            font_download_paths.extend(paths)
            candidates, skipped_candidates, exact_font = _font_candidates(
                shared_root, None, None,
            )
    except FileNotFoundError as exc:
        return _failure(
            "missing", f"required font is missing: {exc}", shared_paths=shared_paths,
            continuation="provide the exact font resources or rerun with --install-missing",
        )
    except PermissionError as exc:
        return _failure("permission", str(exc), shared_paths=shared_paths)
    except InstallFailure as exc:
        return _failure(exc.category, str(exc), shared_paths=shared_paths)
    except (OSError, RuntimeError) as exc:
        return _failure("unavailable", str(exc), shared_paths=shared_paths)
    if not candidates:
        return _failure(
            "missing", "none of the three default Chinese font candidates is available",
            shared_paths=shared_paths, skipped_candidates=skipped_candidates,
            continuation="rerun with --install-missing to supply Source Han Serif TC, or supply the exact required font",
        )

    base_python = Path(python_value).resolve() if python_value else Path(sys.executable).resolve()
    shared_python = _venv_python(shared_root / "dependencies" / "python-runtime")
    if not base_python.is_file():
        return _failure(
            "missing", f"CPython is missing: {base_python}", shared_paths=shared_paths,
            continuation="use a host shell to obtain python-build-standalone install_only_stripped, then rerun with --python",
        )

    python = base_python
    runtime_supply = "reused_selected_python"
    host_install_failure: dict[str, str] | None = None
    costs = {
        "downloaded_bytes": font_downloaded,
        "expanded_bytes": font_downloaded,
        "cache_bytes": _size(shared_root / "cache"),
    }
    probe = _select_font(python, skill_root, workspace, candidates, skipped_candidates, exact_font)
    if (
        probe.get("status") != "PASS"
        and probe.get("category") == "missing_package"
        and shared_python.is_file()
        and shared_python != base_python
    ):
        shared_probe = _select_font(
            shared_python, skill_root, workspace, candidates, skipped_candidates, exact_font,
        )
        if shared_probe.get("status") == "PASS":
            python = shared_python
            runtime_supply = "reused_shared_venv"
            probe = shared_probe
    if probe.get("status") != "PASS" and probe.get("category") == "missing_package" and install_missing:
        try:
            install_cost = _install_packages(
                base_python, shared_root, PACKAGES, network_access,
            )
            runtime_supply = (
                "installed_in_selected_python"
                if network_access else "installed_from_cache_in_selected_python"
            )
        except InstallFailure as exc:
            if exc.category in {"unavailable", "credential"}:
                return _failure(exc.category, str(exc), shared_paths=shared_paths)
            host_install_failure = {"category": exc.category, "detail": str(exc)}
            try:
                python, install_cost = _install_runtime(
                    base_python, shared_root, network_access=network_access,
                )
                runtime_supply = (
                    "installed_in_shared_venv"
                    if network_access else "installed_from_cache_in_shared_venv"
                )
            except PermissionError as shared_exc:
                return _failure(
                    "permission", str(shared_exc), shared_paths=shared_paths,
                    host_install_failure=host_install_failure,
                )
            except InstallFailure as shared_exc:
                return _failure(
                    shared_exc.category, str(shared_exc), shared_paths=shared_paths,
                    host_install_failure=host_install_failure,
                )
            except (OSError, subprocess.SubprocessError) as shared_exc:
                return _failure(
                    "unavailable", str(shared_exc), shared_paths=shared_paths,
                    host_install_failure=host_install_failure,
                )
        except PermissionError as exc:
            return _failure("permission", str(exc), shared_paths=shared_paths)
        except (OSError, subprocess.SubprocessError) as exc:
            return _failure("unavailable", str(exc), shared_paths=shared_paths)
        costs["downloaded_bytes"] = (
            None if install_cost["downloaded_bytes"] is None
            else costs["downloaded_bytes"] + install_cost["downloaded_bytes"]
        )
        costs["expanded_bytes"] = (
            None if install_cost["expanded_bytes"] is None
            else costs["expanded_bytes"] + install_cost["expanded_bytes"]
        )
        costs["cache_bytes"] = install_cost["cache_bytes"]
        probe = _select_font(
            python, skill_root, workspace, candidates, skipped_candidates, exact_font,
        )
    if (
        probe.get("status") != "PASS"
        and probe.get("category") == "resource_invisible"
        and install_missing
        and not exact_font
        and not any(candidate["id"] == "source_han_serif_tc" for candidate in candidates)
    ):
        try:
            downloaded, paths = _supply_source_han(shared_root, network_access)
            font_downloaded += downloaded
            font_download_paths.extend(paths)
            candidates, skipped_candidates, exact_font = _font_candidates(shared_root, None, None)
            probe = _select_font(
                python, skill_root, workspace, candidates, skipped_candidates, exact_font,
            )
            costs["downloaded_bytes"] = (
                None if costs["downloaded_bytes"] is None
                else costs["downloaded_bytes"] + downloaded
            )
            costs["expanded_bytes"] = (
                None if costs["expanded_bytes"] is None
                else costs["expanded_bytes"] + downloaded
            )
        except PermissionError as exc:
            return _failure("permission", str(exc), shared_paths=shared_paths)
        except InstallFailure as exc:
            return _failure(exc.category, str(exc), shared_paths=shared_paths)
        except (OSError, RuntimeError) as exc:
            return _failure("unavailable", str(exc), shared_paths=shared_paths)
    if probe.get("status") != "PASS":
        failed = {
            **probe,
            "shared_paths": shared_paths,
            "runtime": {"python": str(python), "supply": runtime_supply},
            "environment": {
                "network_access": network_access,
                "shared_cache_available": _size(shared_root / "cache") > 0,
            },
            "supply": [{
                "dependency": "base Python packages",
                "action": runtime_supply,
                "path": str(python),
                "downloaded_bytes": (
                    None
                    if costs["downloaded_bytes"] is None
                    else costs["downloaded_bytes"] - font_downloaded
                ),
                "installed_bytes": (
                    None
                    if costs["expanded_bytes"] is None
                    else costs["expanded_bytes"] - font_downloaded
                ),
            }],
            "costs": costs,
        }
        if host_install_failure:
            failed["host_install_failure"] = host_install_failure
        return failed
    selection = probe["selection"]

    result = {
        **probe,
        "status": "HOST_CHECK_REQUIRED" if not host_report_value else "PASS",
        "workspace_check": workspace_check,
        "shared_paths": shared_paths,
        "runtime": {
            "python": str(python),
            "shared_venv": python == shared_python,
            "supply": runtime_supply,
            "font_reused": not font_download_paths,
        },
        "font_selection": selection,
        "font_context": probe["font_context"],
        "environment": {
            "network_access": network_access,
            "shared_cache_available": _size(shared_root / "cache") > 0,
        },
        "supply": [
            {
                "dependency": f"{selection['family']} Chinese fonts",
                "action": "downloaded" if font_download_paths else "reused",
                "paths": sorted({
                    selection["regular"]["path"], selection["bold"]["path"],
                    *font_download_paths,
                }),
                "downloaded_bytes": font_downloaded,
            },
            {
                "dependency": "base Python packages",
                "action": runtime_supply,
                "path": str(python),
                "downloaded_bytes": (
                    None
                    if costs["downloaded_bytes"] is None
                    else costs["downloaded_bytes"] - font_downloaded
                ),
                "installed_bytes": (
                    None
                    if costs["expanded_bytes"] is None
                    else costs["expanded_bytes"] - font_downloaded
                ),
            },
        ],
        "costs": costs,
        "remaining_preflight": ["document_conversion", "latex_pdf", "word_pagination"],
    }
    if host_install_failure:
        result["host_install_failure"] = host_install_failure
    if host_report_value:
        host = _host_checks(Path(host_report_value).resolve(), Path(result["chart"]))
        if host["status"] != "PASS":
            return {**result, **host}
        result["host"] = host
    return result
