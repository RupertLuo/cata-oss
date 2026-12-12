"""Select and run the fixed document capability route before PLAN."""

from __future__ import annotations

import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any


DOCUMENT_PACKAGES = {"pypdf": "pypdf", "pypdfium2": "pypdfium2", "Pillow": "PIL"}
DOCUMENT_PACKAGE_PINS = ("pypdf==6.15.0", "pypdfium2==5.13.0", "Pillow==12.3.0")
LIBREOFFICE_VERSION = "26.8.0"
LIBREOFFICE_MSI = (
    f"LibreOffice_{LIBREOFFICE_VERSION}_Win_x86-64.msi",
    f"https://download.documentfoundation.org/libreoffice/stable/{LIBREOFFICE_VERSION}/"
    f"win/x86_64/LibreOffice_{LIBREOFFICE_VERSION}_Win_x86-64.msi",
)
PORTABLE_TOOLS = {
    ("Windows", "AMD64", "pandoc"): (
        "pandoc-3.10.2-windows-x86_64.zip",
        "https://github.com/jgm/pandoc/releases/download/3.10.2/pandoc-3.10.2-windows-x86_64.zip",
        "pandoc-3.10.2/pandoc.exe",
    ),
    ("Darwin", "x86_64", "pandoc"): (
        "pandoc-3.10.2-x86_64-macOS.zip",
        "https://github.com/jgm/pandoc/releases/download/3.10.2/pandoc-3.10.2-x86_64-macOS.zip",
        "pandoc-3.10.2/bin/pandoc",
    ),
    ("Darwin", "arm64", "pandoc"): (
        "pandoc-3.10.2-arm64-macOS.zip",
        "https://github.com/jgm/pandoc/releases/download/3.10.2/pandoc-3.10.2-arm64-macOS.zip",
        "pandoc-3.10.2/bin/pandoc",
    ),
    ("Windows", "AMD64", "tectonic"): (
        "tectonic-0.17.0-x86_64-pc-windows-msvc.zip",
        "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-pc-windows-msvc.zip",
        "tectonic.exe",
    ),
    ("Darwin", "x86_64", "tectonic"): (
        "tectonic-0.17.0-x86_64-apple-darwin.tar.gz",
        "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-apple-darwin.tar.gz",
        "tectonic",
    ),
    ("Darwin", "arm64", "tectonic"): (
        "tectonic-0.17.0-aarch64-apple-darwin.tar.gz",
        "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-aarch64-apple-darwin.tar.gz",
        "tectonic",
    ),
}
FAILURE_CATEGORIES = {
    "missing",
    "broken_installation",
    "permission",
    "credential",
    "unavailable",
    "resource_invisible",
    "replacement_required",
}
WINDOWS_CJK_ALIASES = {
    "Source Han Serif TC": ("思源宋體",),
    "SimSun": ("宋体",),
    "KaiTi": ("楷体",),
}


def _normalize_pdf_font_name(name: str) -> str:
    name = re.sub(r"^/?[A-Z]{6}\+", "", name)
    name = re.sub(r"-Identity-H$", "", name)
    return name.casefold().replace(" ", "").replace("-", "").lstrip("/")


class InstallFailure(RuntimeError):
    def __init__(
        self,
        category: str,
        detail: str,
        host_failure: dict[str, str] | None = None,
        supply: list[dict[str, Any]] | None = None,
        costs: dict[str, int | None] | None = None,
    ) -> None:
        super().__init__(detail)
        self.category = category
        self.host_failure = host_failure
        self.supply = supply or []
        self.costs = costs or {}


def _failure(category: str, detail: str, **extra: Any) -> dict[str, Any]:
    return {"status": "FAIL", "category": category, "detail": detail, **extra}


def _attempts_error(
    name: str,
    status: str,
    attempts: Any,
    retry_not_run_reason: Any,
) -> str | None:
    if not isinstance(attempts, list) or not 1 <= len(attempts) <= 2:
        return f"Word {name} requires one initial call and at most one diagnosed retry"
    if any(
        not isinstance(attempt, dict)
        or not isinstance(attempt.get("call"), dict)
        or not isinstance(attempt["call"].get("entry_point"), str)
        or not attempt["call"]["entry_point"].strip()
        or not isinstance(attempt["call"].get("arguments"), dict)
        or attempt.get("status") not in {"PASS", "FAIL"}
        or not isinstance(attempt.get("detail"), str)
        or not attempt["detail"].strip()
        or not isinstance(attempt.get("evidence"), dict)
        or not attempt["evidence"]
        for attempt in attempts
    ):
        return f"Word {name} attempt records are invalid"
    if len(attempts) == 1:
        if attempts[0]["status"] != status:
            return f"Word {name} result does not match its call"
        if status == "FAIL" and (
            not isinstance(retry_not_run_reason, str)
            or not retry_not_run_reason.strip()
        ):
            return f"Word {name} must explain why no evidence-based retry was legal"
        return None
    retry = attempts[1]
    if (
        attempts[0]["status"] != "FAIL"
        or retry["status"] != status
        or not isinstance(retry.get("correction"), str)
        or not retry["correction"].strip()
        or not isinstance(retry.get("basis"), str)
        or not retry["basis"].strip()
    ):
        return f"Word {name} retry must record its correction, basis, and result"
    return None


def _paths_match(left: Any, right: Any) -> bool:
    if not isinstance(left, str) or not isinstance(right, str):
        return False
    try:
        return Path(left).resolve() == Path(right).resolve()
    except (OSError, RuntimeError, ValueError):
        return False


def _call_matches_artifact(name: str, attempt: dict[str, Any], evidence: dict[str, Any]) -> bool:
    argument, artifact = (
        ("output", "docx") if name == "production" else ("source_docx", "source_docx")
    )
    call_path = attempt["call"]["arguments"].get(argument)
    artifact_path = evidence.get(artifact)
    return _paths_match(call_path, artifact_path)


def _capability_error(name: str, item: Any) -> str | None:
    if not isinstance(item, dict):
        return f"Word {name} did not return a callable result"
    status = item.get("status")
    attempts = item.get("attempts")
    if (
        status not in {"PASS", "UNAVAILABLE", "FAIL"}
        or item.get("entry_point") not in {"provided", "not_provided"}
        or not isinstance(item.get("detail"), str)
        or not item["detail"].strip()
        or not isinstance(item.get("evidence"), dict)
        or not isinstance(attempts, list)
    ):
        return f"Word {name} did not return a callable result"
    if status == "UNAVAILABLE":
        if item["entry_point"] != "not_provided" or attempts:
            return f"Word {name} may be unavailable only when complete discovery found no entry point"
        return None
    if item["entry_point"] != "provided":
        return f"Word {name} requires a provided entry point"
    if error := _attempts_error(name, status, attempts, item.get("retry_not_run_reason")):
        return error
    if item["evidence"] != attempts[-1]["evidence"]:
        return f"Word {name} result does not match its final attempt"
    if status == "PASS" and not _call_matches_artifact(name, attempts[-1], item["evidence"]):
        return f"Word {name} result does not match its call artifact"
    continuation = item.get("continuation")
    if continuation is None:
        return None
    if (
        name != "pagination"
        or status != "PASS"
        or not isinstance(continuation, dict)
        or continuation.get("status") not in {"PASS", "FAIL"}
        or not isinstance(continuation.get("detail"), str)
        or not continuation["detail"].strip()
        or not isinstance(continuation.get("evidence"), dict)
        or not continuation["evidence"]
    ):
        return f"Word {name} continuation record is invalid"
    if error := _attempts_error(
        f"{name} continuation",
        continuation["status"],
        continuation.get("attempts"),
        continuation.get("retry_not_run_reason"),
    ):
        return error
    if any(
        not isinstance(attempt["call"]["arguments"].get("source_docx"), str)
        or not attempt["call"]["arguments"]["source_docx"].strip()
        for attempt in continuation["attempts"]
    ):
        return f"Word {name} continuation call must name its source DOCX"
    if continuation["evidence"] != continuation["attempts"][-1]["evidence"]:
        return f"Word {name} continuation result does not match its final attempt"
    if (
        continuation["status"] == "PASS"
        and not _call_matches_artifact(
            "pagination", continuation["attempts"][-1], continuation["evidence"]
        )
    ):
        return f"Word {name} continuation result does not match its call artifact"
    return None


def _proves_font_candidate_failure(
    evidence: dict[str, Any], font_selection: dict[str, Any] | None,
) -> bool:
    if any(
        not isinstance(evidence.get(field), str) or not evidence[field].strip()
        for field in ("candidate", "target_text")
    ) or not isinstance(font_selection, dict):
        return False
    if (
        evidence["candidate"] != font_selection.get("candidate")
        or not any(
            "\u3400" <= character <= "\u9fff" or "\uf900" <= character <= "\ufaff"
            for character in evidence["target_text"]
        )
    ):
        return False
    if evidence.get("check") == "cjk_text_mapping":
        expected = evidence.get("expected_family")
        observed = evidence.get("observed_families")
        if observed is None:
            observed = [evidence.get("observed_family")]
        if not isinstance(observed, list) or any(
            not isinstance(name, str) or not name.strip() for name in observed
        ):
            return False
        expected_names = {
            name.casefold().replace(" ", "").replace("-", "")
            for name in (
                font_selection.get("family"),
                font_selection.get("word_family"),
            )
            if isinstance(name, str) and name.strip()
        }
        selected_names = expected_names | {
            _normalize_pdf_font_name(name)
            for name in (
                font_selection.get("regular", {}).get("postscript_name"),
                font_selection.get("bold", {}).get("postscript_name"),
                *WINDOWS_CJK_ALIASES.get(font_selection["candidate"], ()),
            )
            if isinstance(name, str) and name.strip()
        }
        observed_names = {
            _normalize_pdf_font_name(name)
            for name in observed if name != "<unresolved>"
        }
        return (
            isinstance(expected, str) and bool(expected.strip())
            and expected.casefold().replace(" ", "").replace("-", "") in expected_names
            and bool(observed_names)
            and any(name not in selected_names for name in observed_names)
        )
    return (
        evidence.get("check") == "cjk_bold_effect"
        and evidence.get("expected_bold") is True
        and evidence.get("observed_bold") is False
    )


def _read_host_report(
    path_value: str, font_selection: dict[str, Any] | None = None,
) -> dict[str, Any]:
    try:
        report = json.loads(Path(path_value).resolve(strict=True).read_text(encoding="utf-8"))
    except PermissionError as exc:
        return _failure("permission", f"Word capability report is unreadable: {exc}")
    except (OSError, json.JSONDecodeError) as exc:
        return _failure("unavailable", f"Word capability report is unavailable: {exc}")
    if not isinstance(report, dict) or set(report) - {
        "skill_discovery", "production", "pagination", "word_font", "supply",
    }:
        return _failure("unavailable", "Word capability report fields are invalid")
    discovery = report.get("skill_discovery")
    if (
        not isinstance(discovery, dict)
        or discovery.get("status") not in {"COMPLETE", "INCOMPLETE"}
        or not isinstance(discovery.get("detail"), str)
        or not discovery["detail"].strip()
        or not isinstance(discovery.get("sources"), list)
        or not discovery["sources"]
        or not isinstance(discovery.get("relevant_skills"), list)
    ):
        return _failure("unavailable", "Skill discovery record is invalid")
    discovery_rows = [*discovery["sources"], *discovery["relevant_skills"]]
    if any(
        not isinstance(row, dict)
        or not isinstance(row.get("name"), str)
        or not row["name"].strip()
        or row.get("status") not in {"COMPLETE", "INCOMPLETE"}
        or not isinstance(row.get("detail"), str)
        or not row["detail"].strip()
        or not isinstance(row.get("evidence"), dict)
        or not row["evidence"]
        for row in discovery_rows
    ):
        return _failure("unavailable", "Skill discovery source or instruction record is invalid")
    if discovery["status"] != "COMPLETE" or any(
        row["status"] != "COMPLETE" for row in discovery_rows
    ):
        return _failure(
            "unavailable",
            f"Skill discovery is incomplete: {discovery['detail']}",
            skill_discovery=discovery,
        )
    supply = report.get("supply", [])
    if (
        not isinstance(supply, list)
        or any(
            not isinstance(item, dict)
            or not isinstance(item.get("dependency"), str)
            or not item["dependency"].strip()
            or not isinstance(item.get("action"), str)
            or not item["action"].strip()
            or any(
                value is not None
                and (
                    not isinstance(value, int)
                    or isinstance(value, bool)
                    or value < 0
                )
                for key, value in item.items()
                if key.endswith("_bytes")
            )
            for item in supply
        )
    ):
        return _failure("unavailable", "Word capability supply record is invalid")
    for name in ("production", "pagination"):
        item = report.get(name)
        if error := _capability_error(name, item):
            return _failure("unavailable", error)
    word_font = report.get("word_font")
    if word_font is not None:
        if (
            not isinstance(word_font, dict)
            or word_font.get("status") not in {"PASS", "FAIL"}
            or not isinstance(word_font.get("detail"), str)
            or not word_font["detail"].strip()
            or not isinstance(word_font.get("evidence"), dict)
        ):
            return _failure("unavailable", "Word font check did not return a callable result")
        if word_font["status"] == "FAIL":
            if (
                not word_font["evidence"]
                or not isinstance(word_font.get("font_candidate_rejected"), bool)
            ):
                return _failure("unavailable", "Word font check did not return a callable result")
            if error := _attempts_error(
                "font", "FAIL", word_font.get("attempts"),
                word_font.get("retry_not_run_reason"),
            ):
                return _failure("unavailable", error)
            if word_font["evidence"] != word_font["attempts"][-1]["evidence"]:
                return _failure("unavailable", "Word font result does not match its final attempt")
            if (
                word_font["evidence"].get("check") == "cjk_text_mapping"
                and ("observed_family" in word_font["evidence"])
                == ("observed_families" in word_font["evidence"])
            ):
                return _failure(
                    "unavailable",
                    "Word font candidate rejection evidence must use exactly one observed family field",
                )
            if word_font["font_candidate_rejected"] != _proves_font_candidate_failure(
                word_font["evidence"], font_selection,
            ):
                return _failure("unavailable", "Word font candidate rejection does not match CJK output evidence")
            category = word_font.get("category", "resource_invisible")
            return _failure(
                category if category in FAILURE_CATEGORIES else "resource_invisible",
                f"Word font: {word_font['detail']}",
                font_candidate_rejected=word_font["font_candidate_rejected"],
                font_candidate=word_font["evidence"].get("candidate"),
                continuation=word_font.get(
                    "continuation",
                    "obtain the exact font legally or request a specific replacement choice",
                ),
                host_capabilities={
                    **{
                        name: report[name]
                        for name in ("skill_discovery", "production", "pagination")
                    },
                    "word_font": word_font,
                },
            )
    return report


def _download(url: str, target: Path) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "academic-pipeline-preflight/1"})
        with urllib.request.urlopen(request, timeout=120) as response, tempfile.NamedTemporaryFile(
            mode="wb", dir=target.parent, prefix=f".{target.name}.", delete=False
        ) as output:
            temporary = Path(output.name)
            while chunk := response.read(1024 * 1024):
                output.write(chunk)
        temporary.replace(target)
        return target.stat().st_size
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def _portable_tool(
    name: str, shared_root: Path, network_access: bool = True,
) -> tuple[str, dict[str, int], str]:
    machine = platform.machine()
    machine = "AMD64" if machine.casefold() in {"amd64", "x86_64"} and platform.system() == "Windows" else machine
    declaration = PORTABLE_TOOLS.get((platform.system(), machine, name))
    if declaration is None:
        raise RuntimeError(f"no approved portable {name} build for {platform.system()} {machine}")
    archive_name, url, executable_relative = declaration
    version = "3.10.2" if name == "pandoc" else "0.17.0"
    root = shared_root / "dependencies" / f"{name}-{version}"
    executable = root.joinpath(*Path(executable_relative).parts)
    if executable.is_file():
        return str(executable), {"downloaded_bytes": 0, "expanded_bytes": 0}, "reused"
    archive = shared_root / "cache" / "downloads" / archive_name
    if not archive.is_file() and not network_access:
        raise InstallFailure(
            "unavailable", f"cached {name} archive is missing and network access is disabled",
        )
    archive_reused = archive.is_file()
    downloaded = 0 if archive_reused else _download(url, archive)
    installed = False
    try:
        before = (
            sum(path.stat().st_size for path in root.rglob("*") if path.is_file())
            if root.exists() else 0
        )
        root.mkdir(parents=True, exist_ok=True)

        def safe_target(member: str) -> Path:
            target = root.joinpath(*Path(member).parts).resolve()
            if not target.is_relative_to(root.resolve()):
                raise RuntimeError(f"unsafe {name} archive member: {member}")
            return target

        if archive.suffix == ".zip":
            with zipfile.ZipFile(archive) as package:
                for member in package.infolist():
                    safe_target(member.filename)
                package.extractall(root)
        else:
            with tarfile.open(archive, "r:gz") as package:
                for member in package.getmembers():
                    safe_target(member.name)
                    if member.issym() or member.islnk():
                        raise RuntimeError(f"linked {name} archive member is not allowed: {member.name}")
                package.extractall(root)
        if not executable.is_file():
            raise RuntimeError(f"portable {name} archive did not contain {executable_relative}")
        executable.chmod(executable.stat().st_mode | 0o100)
        installed = True
        after = sum(path.stat().st_size for path in root.rglob("*") if path.is_file())
    except (PermissionError, zipfile.BadZipFile, tarfile.TarError, OSError, RuntimeError) as exc:
        if downloaded or installed:
            category = (
                "permission" if isinstance(exc, PermissionError)
                else "broken_installation" if isinstance(exc, (zipfile.BadZipFile, tarfile.TarError))
                else "resource_invisible"
            )
            supplied = {
                "dependency": name.title() if installed else f"{name.title()} archive",
                "action": (
                    "downloaded" if downloaded else "installed_from_cache"
                ),
                "path": str(executable if installed else archive),
                "downloaded_bytes": downloaded,
                "installed_bytes": None,
            }
            raise InstallFailure(
                category,
                str(exc),
                supply=[supplied],
                costs={"downloaded_bytes": downloaded, "expanded_bytes": None},
            ) from exc
        raise
    return (
        str(executable),
        {
            "downloaded_bytes": downloaded,
            "expanded_bytes": max(0, after - before),
        },
        "installed_from_cache" if archive_reused else "downloaded",
    )


def _missing_document_packages(python: Path) -> list[str]:
    modules = json.dumps(DOCUMENT_PACKAGES)
    completed = subprocess.run(
        [
            str(python),
            "-c",
            (
                "import importlib.util,json,sys; modules=json.loads(sys.argv[1]); "
                "print(json.dumps([package for package,module in modules.items() "
                "if importlib.util.find_spec(module) is None]))"
            ),
            modules,
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=30,
    )
    if completed.returncode != 0:
        raise RuntimeError(
            (completed.stderr or completed.stdout or "selected Python package check failed").strip()
        )
    try:
        missing = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError("selected Python package check returned invalid JSON") from exc
    if not isinstance(missing, list) or any(not isinstance(name, str) for name in missing):
        raise RuntimeError("selected Python package check returned invalid packages")
    return missing


def _base_runtime() -> Any:
    path = Path(__file__).resolve().with_name("base_preflight.py")
    spec = importlib.util.spec_from_file_location("academic_pipeline_base_for_documents", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("base Preflight runtime cannot be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _install_document_runtime(
    python: Path,
    shared_root: Path,
    network_access: bool = True,
) -> tuple[Path, dict[str, int | None], str, dict[str, str] | None]:
    module = _base_runtime()
    try:
        packages = tuple(dict.fromkeys((*module.PACKAGES, *DOCUMENT_PACKAGE_PINS)))
        shared_python = module._venv_python(shared_root / "dependencies/python-runtime")
        try:
            costs = module._install_packages(
                python, shared_root, packages, network_access,
            )
            supply = (
                f"installed{'_from_cache' if not network_access else ''}_in_"
                f"{'shared_venv' if python == shared_python else 'selected_python'}"
            )
            return python, costs, supply, None
        except module.InstallFailure as host_failure:
            if host_failure.category in {"unavailable", "credential"} or python == shared_python:
                raise InstallFailure(host_failure.category, str(host_failure)) from host_failure
            host_record = {
                "category": host_failure.category,
                "detail": str(host_failure),
            }
            try:
                selected, costs = module._install_runtime(
                    python, shared_root, packages=packages, network_access=network_access,
                )
            except module.InstallFailure as shared_failure:
                raise InstallFailure(
                    shared_failure.category, str(shared_failure), host_record,
                ) from shared_failure
            except PermissionError as shared_failure:
                raise InstallFailure(
                    "permission", str(shared_failure), host_record,
                ) from shared_failure
            except (OSError, subprocess.SubprocessError) as shared_failure:
                raise InstallFailure(
                    "unavailable", str(shared_failure), host_record,
                ) from shared_failure
            supply = (
                "installed_in_shared_venv"
                if network_access else "installed_from_cache_in_shared_venv"
            )
            return selected, costs, supply, host_record
    except module.InstallFailure as exc:
        raise InstallFailure(exc.category, str(exc)) from exc


def _tool(path_value: str | None, names: tuple[str, ...], required: bool = True) -> str | None:
    candidate = Path(path_value).resolve() if path_value else None
    if candidate is None:
        found = next((shutil.which(name) for name in names if shutil.which(name)), None)
        candidate = Path(found).resolve() if found else None
    if candidate is None or not candidate.is_file():
        if required:
            raise FileNotFoundError(path_value or names[0])
        return None
    return str(candidate)


def _libreoffice_version(executable: Path) -> str:
    console = executable.with_suffix(".com")
    command = console if console.is_file() else executable
    completed = subprocess.run(
        [str(command), "--headless", "--version"],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=30,
    )
    detail = (completed.stdout or completed.stderr).strip()
    if completed.returncode != 0 or "LibreOffice" not in detail:
        raise RuntimeError(detail or f"LibreOffice version check exited {completed.returncode}")
    return detail


def _existing_libreoffice(
    path_value: str | None, shared_root: Path,
) -> tuple[str, str, str] | None:
    if path_value:
        candidates = [(Path(path_value).resolve(), "reused_existing_installation")]
    else:
        candidates = [(
            shared_root / "dependencies" / f"libreoffice-{LIBREOFFICE_VERSION}"
            / "program" / "soffice.exe",
            "reused_shared_installation",
        )]
        candidates.extend(
            (Path(root) / "LibreOffice/program/soffice.exe", "reused_existing_installation")
            for name in ("PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432")
            if (root := os.environ.get(name))
        )
        candidates.extend(
            (Path(found).resolve(), "reused_existing_installation")
            for name in ("soffice", "libreoffice")
            if (found := shutil.which(name))
        )
    failures = []
    seen: set[Path] = set()
    for candidate, action in candidates:
        candidate = candidate.resolve()
        if candidate in seen or not candidate.is_file():
            continue
        seen.add(candidate)
        try:
            return str(candidate), action, _libreoffice_version(candidate)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            failures.append(f"{candidate}: {exc}")
    if path_value:
        if failures:
            raise InstallFailure("broken_installation", "; ".join(failures))
        raise FileNotFoundError(path_value)
    if failures:
        raise InstallFailure("broken_installation", "; ".join(failures))
    return None


def _supply_libreoffice(
    shared_root: Path, network_access: bool = True,
) -> tuple[str, dict[str, int], str, str, str]:
    machine = platform.machine()
    if platform.system() != "Windows" or machine.casefold() not in {"amd64", "x86_64"}:
        raise InstallFailure(
            "unavailable",
            f"no approved LibreOffice supply for {platform.system()} {machine}",
        )
    archive_name, url = LIBREOFFICE_MSI
    root = shared_root / f"dependencies/libreoffice-{LIBREOFFICE_VERSION}"
    executable = root / "program/soffice.exe"
    archive = shared_root / "cache/downloads" / archive_name
    log = shared_root / "cache/logs" / f"libreoffice-{LIBREOFFICE_VERSION}-administrative-install.log"
    archive_reused = archive.is_file()
    downloaded = 0
    try:
        if not archive_reused:
            if not network_access:
                raise InstallFailure(
                    "unavailable",
                    "cached LibreOffice MSI is missing and network access is disabled",
                )
            downloaded = _download(url, archive)
        before = sum(path.stat().st_size for path in root.rglob("*") if path.is_file()) if root.exists() else 0
        root.mkdir(parents=True, exist_ok=True)
        log.parent.mkdir(parents=True, exist_ok=True)
        completed = subprocess.run(
            [
                "msiexec.exe", "/a", str(archive), "/qn",
                f"TARGETDIR={root}", "/L*V", str(log),
            ],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            timeout=600,
        )
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout).strip()
            raise RuntimeError(
                f"LibreOffice administrative expansion exited {completed.returncode}: "
                f"{detail or 'see installer log'}; log: {log}"
            )
        if not executable.is_file():
            raise RuntimeError(f"LibreOffice MSI did not contain program/soffice.exe; log: {log}")
        version = _libreoffice_version(executable)
        after = sum(path.stat().st_size for path in root.rglob("*") if path.is_file())
    except InstallFailure:
        raise
    except PermissionError as exc:
        category = "permission"
        detail = str(exc)
    except FileNotFoundError as exc:
        category = "unavailable"
        detail = f"Windows Installer is unavailable: {exc}"
    except subprocess.TimeoutExpired as exc:
        category = "unavailable"
        detail = f"LibreOffice administrative expansion timed out: {exc}; log: {log}"
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        category = "broken_installation"
        detail = str(exc)
    else:
        return (
            str(executable),
            {"downloaded_bytes": downloaded, "expanded_bytes": max(0, after - before)},
            "expanded_from_cached_msi" if archive_reused else "downloaded_and_expanded",
            version,
            str(log),
        )
    supply = []
    if archive.is_file():
        supply.append({
            "dependency": "LibreOffice MSI",
            "action": "reused_cached_msi" if archive_reused else "downloaded",
            "path": str(archive),
            "downloaded_bytes": downloaded,
            "installed_bytes": None,
            "log": str(log),
        })
    raise InstallFailure(
        category,
        detail,
        supply=supply,
        costs={"downloaded_bytes": downloaded, "expanded_bytes": None},
    )


def _runtime_inputs(
    *,
    python_value: str | None = None,
    shared_root: Path,
    word_pagination: str,
    pandoc_value: str | None,
    latex_engine_value: str | None,
    libreoffice_value: str | None,
    word_font_value: str | None,
    install_missing: bool,
    network_access: bool = True,
    font_selection: dict[str, Any] | None = None,
) -> dict[str, Any]:
    shared_root = Path(shared_root).resolve()
    python = Path(python_value).resolve() if python_value else Path(sys.executable).resolve()
    shared_python = shared_root / "dependencies/python-runtime" / (
        "Scripts/python.exe" if platform.system() == "Windows" else "bin/python"
    )
    runtime_costs = {"downloaded_bytes": 0, "expanded_bytes": 0}
    python_supply = "reused_selected_python"
    host_install_failure = None

    if not isinstance(font_selection, dict):
        return _failure(
            "unavailable",
            "Base Preflight font_selection is required for document Preflight",
        )

    def runtime_context() -> dict[str, Any]:
        runtime = {"python": str(python), "supply": python_supply}
        if host_install_failure:
            runtime["host_install_failure"] = host_install_failure
        cache = shared_root / "cache"
        cache_bytes = runtime_costs.get("cache_bytes")
        if "cache_bytes" not in runtime_costs:
            cache_bytes = sum(
                path.stat().st_size for path in cache.rglob("*") if path.is_file()
            ) if cache.exists() else 0
        return {
            "runtime": runtime,
            "host_install_failure": host_install_failure,
            "supply": [{
                "dependency": "document Python packages",
                "action": python_supply,
                "path": str(python),
                "downloaded_bytes": runtime_costs["downloaded_bytes"],
                "installed_bytes": runtime_costs["expanded_bytes"],
            }],
            "costs": {
                **runtime_costs,
                "cache_growth_bytes": 0,
                "cache_bytes": cache_bytes,
            },
            "environment": {
                "network_access": network_access,
                "shared_cache_available": (
                    cache.is_dir() and any(path.is_file() for path in cache.rglob("*"))
                ),
            },
        }
    try:
        missing_packages = _missing_document_packages(python)
        if missing_packages and shared_python.is_file() and shared_python != python:
            if not _missing_document_packages(shared_python):
                python = shared_python
                python_supply = "reused_shared_venv"
                missing_packages = []
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        return _failure("broken_installation", str(exc))
    if missing_packages:
        if install_missing:
            try:
                python, costs, python_supply, host_install_failure = _install_document_runtime(
                    python, shared_root, network_access,
                )
            except InstallFailure as exc:
                host_install_failure = exc.host_failure
                return _failure(exc.category, str(exc), **runtime_context())
            except PermissionError as exc:
                return _failure("permission", str(exc))
            except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                return _failure("broken_installation", str(exc))
            runtime_costs = costs
            try:
                missing_packages = _missing_document_packages(python)
            except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                return _failure("broken_installation", str(exc), **runtime_context())
            if missing_packages:
                return _failure(
                    "broken_installation",
                    f"installed document packages are still unavailable: {', '.join(missing_packages)}",
                    **runtime_context(),
                )
        if missing_packages:
            return _failure(
                "missing",
                f"document Python packages are missing: {', '.join(missing_packages)}",
                continuation="rerun with --install-missing or use a host extension that supplies pypdf, pypdfium2 and Pillow",
                **runtime_context(),
            )
    provenance = runtime_context()
    supply = list(provenance["supply"])
    tool_costs: dict[str, int | None] = {
        "downloaded_bytes": 0, "expanded_bytes": 0,
    }

    def add_external_costs(costs: dict[str, int | None]) -> None:
        for field in tool_costs:
            value = costs.get(field, 0)
            tool_costs[field] = (
                None
                if tool_costs[field] is None or value is None
                else tool_costs[field] + value
            )

    def supply_context() -> dict[str, Any]:
        context = runtime_context()
        context["supply"] = list(supply)
        context["costs"] = {
            "downloaded_bytes": (
                None if (
                    runtime_costs["downloaded_bytes"] is None
                    or tool_costs["downloaded_bytes"] is None
                )
                else tool_costs["downloaded_bytes"] + runtime_costs["downloaded_bytes"]
            ),
            "expanded_bytes": (
                None if (
                    runtime_costs["expanded_bytes"] is None
                    or tool_costs["expanded_bytes"] is None
                )
                else tool_costs["expanded_bytes"] + runtime_costs["expanded_bytes"]
            ),
            "cache_growth_bytes": 0,
            "cache_bytes": sum(
                path.stat().st_size
                for path in (shared_root / "cache").rglob("*")
                if path.is_file()
            ) if (shared_root / "cache").exists() else 0,
        }
        return context

    try:
        fonts = {
            "regular": str(Path(font_selection["regular"]["path"]).resolve(strict=True)),
            "bold": str(Path(font_selection["bold"]["path"]).resolve(strict=True)),
        }
        if word_font_value and Path(word_font_value).resolve() != Path(fonts["regular"]):
            raise RuntimeError("--word-font cannot replace the font selected by base Preflight")
        supply.append({
            "dependency": f"{font_selection['family']} document fonts",
            "action": "reused", "paths": sorted(set(fonts.values())),
            "downloaded_bytes": 0,
        })
        pandoc = _tool(pandoc_value, ("pandoc",), required=False)
        pandoc_supply = "reused"
        if pandoc is None:
            if pandoc_value or not install_missing:
                raise FileNotFoundError(pandoc_value or "pandoc")
            pandoc, costs, pandoc_supply = _portable_tool(
                "pandoc", shared_root, network_access,
            )
            add_external_costs(costs)
        supply.append({"dependency": "Pandoc", "action": pandoc_supply, "path": pandoc})
        latex_engine = _tool(latex_engine_value, ("xelatex", "tectonic"), required=False)
        latex_supply = "reused"
        if latex_engine is None:
            if latex_engine_value or not install_missing:
                raise FileNotFoundError(latex_engine_value or "xelatex/tectonic")
            latex_engine, costs, latex_supply = _portable_tool(
                "tectonic", shared_root, network_access,
            )
            add_external_costs(costs)
        supply.append({
            "dependency": "LaTeX engine", "action": latex_supply, "path": latex_engine,
        })
        libreoffice = None
        if word_pagination == "libreoffice":
            try:
                existing = _existing_libreoffice(libreoffice_value, shared_root)
            except InstallFailure as exc:
                if libreoffice_value or not install_missing:
                    raise
                supply.append({
                    "dependency": "LibreOffice",
                    "action": "unusable_existing_installation",
                    "detail": str(exc),
                    "downloaded_bytes": 0,
                    "installed_bytes": 0,
                })
                existing = None
            if existing:
                libreoffice, libreoffice_supply, libreoffice_version = existing
                libreoffice_costs = {"downloaded_bytes": 0, "expanded_bytes": 0}
                libreoffice_log = None
            else:
                if platform.system() == "Darwin":
                    return _failure(
                        "missing",
                        "LibreOffice was not found on this macOS host",
                        continuation="install LibreOffice with brew install --cask libreoffice, then rerun document Preflight",
                        **supply_context(),
                    )
                if not install_missing:
                    raise FileNotFoundError("soffice")
                (
                    libreoffice, libreoffice_costs, libreoffice_supply,
                    libreoffice_version, libreoffice_log,
                ) = _supply_libreoffice(shared_root, network_access)
                add_external_costs(libreoffice_costs)
            supply.append({
                "dependency": "LibreOffice", "action": libreoffice_supply,
                "path": libreoffice, "version": libreoffice_version,
                "downloaded_bytes": libreoffice_costs["downloaded_bytes"],
                "installed_bytes": libreoffice_costs["expanded_bytes"],
                **({"log": libreoffice_log} if libreoffice_log else {}),
            })
    except PermissionError as exc:
        return _failure("permission", str(exc), **supply_context())
    except InstallFailure as exc:
        supply.extend(exc.supply)
        add_external_costs(exc.costs)
        return _failure(exc.category, str(exc), **supply_context())
    except FileNotFoundError as exc:
        return _failure(
            "missing",
            f"required document capability is missing: {exc}",
            continuation="obtain the exact dependency through its approved channel or rerun with --install-missing",
            **supply_context(),
        )
    except urllib.error.HTTPError as exc:
        return _failure(
            "credential" if exc.code in {401, 403} else "unavailable",
            str(exc), **supply_context(),
        )
    except urllib.error.URLError as exc:
        return _failure("unavailable", str(exc), **supply_context())
    except (zipfile.BadZipFile, tarfile.TarError) as exc:
        return _failure("broken_installation", str(exc), **supply_context())
    except (OSError, RuntimeError) as exc:
        return _failure("resource_invisible", str(exc), **supply_context())
    return {
        "python": str(python),
        "python_supply": python_supply,
        "host_install_failure": host_install_failure,
        "pandoc": pandoc,
        "latex_engine": latex_engine,
        "libreoffice": libreoffice,
        "font_selection": font_selection,
        "supply": supply,
        "costs": supply_context()["costs"],
    }


def _run_fixed_probe(python_value: str | None = None, **arguments: Any) -> dict[str, Any]:
    skill_root = Path(arguments.pop("skill_root"))
    command = [
        str(Path(python_value).resolve() if python_value else Path(sys.executable).resolve()),
        str(skill_root / "scripts/document_fixture_probe.py"),
        "--asset-root", str(skill_root / "assets/preflight/document"),
    ]
    for name, value in arguments.items():
        if value is None:
            continue
        option = f"--{name.replace('_', '-')}"
        if isinstance(value, bool):
            if value:
                command.append(option)
        elif isinstance(value, (dict, list, tuple)):
            command.extend((option, json.dumps(value, ensure_ascii=False)))
        else:
            command.extend((option, str(value)))
    try:
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            timeout=300,
        )
    except FileNotFoundError as exc:
        return _failure("missing", str(exc))
    except PermissionError as exc:
        return _failure("permission", str(exc))
    except (OSError, subprocess.SubprocessError) as exc:
        return _failure("unavailable", str(exc))
    try:
        result = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return _failure(
            "broken_installation",
            (completed.stderr or completed.stdout or "fixed document probe returned no JSON").strip(),
        )
    if not isinstance(result, dict) or "status" not in result:
        return _failure("broken_installation", "fixed document probe returned an invalid result")
    return result


def run_document_preflight(
    *,
    workspace: Path,
    skill_root: Path,
    shared_root: Path,
    host_report_value: str | None,
    python_value: str | None = None,
    pandoc_value: str | None,
    latex_engine_value: str | None,
    libreoffice_value: str | None,
    word_font_value: str | None,
    install_missing: bool,
    network_access: bool = True,
    font_selection: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not host_report_value:
        return {
            "status": "HOST_CHECK_REQUIRED",
            "detail": "complete host Skill discovery, then call Word production and pagination separately",
            "required_host_checks": [
                "skill_discovery", "word_production", "word_pagination",
            ],
        }
    report = _read_host_report(host_report_value, font_selection)
    if report.get("status") == "FAIL":
        capabilities = report.get("host_capabilities")
        if isinstance(capabilities, dict) and isinstance(font_selection, dict):
            result = {
                **report,
                "font_selection": font_selection,
                "word_routes": {
                    "production": (
                        "harness" if capabilities["production"]["status"] == "PASS" else "pandoc"
                    ),
                    "pagination": (
                        "harness" if capabilities["pagination"]["status"] == "PASS" else "libreoffice"
                    ),
                },
            }
            if (
                report.get("font_candidate_rejected") is True
                and report.get("font_candidate") == font_selection["candidate"]
            ):
                result["rejected_font_candidate"] = font_selection["candidate"]
            return result
        return report
    production = "harness" if report["production"]["status"] == "PASS" else "pandoc"
    pagination = "harness" if report["pagination"]["status"] == "PASS" else "libreoffice"
    continuation = report["pagination"].get("continuation")
    host_capabilities = {
        name: report[name]
        for name in ("skill_discovery", "production", "pagination")
    }
    if "word_font" in report:
        host_capabilities["word_font"] = report["word_font"]
    work_dir = workspace / "tmp/preflight/document"
    fallback_docx = (work_dir / "word-sample.docx").resolve()
    if (
        production == "harness"
        and report["pagination"]["status"] == "FAIL"
        and not _paths_match(
            report["pagination"]["attempts"][-1]["call"]["arguments"].get("source_docx"),
            report["production"]["evidence"].get("docx"),
        )
    ):
        return _failure(
            "unavailable",
            "Word pagination failed call did not use the selected DOCX",
            host_capabilities=host_capabilities,
        )
    if (
        production == "pandoc"
        and pagination == "harness"
        and continuation
        and continuation["status"] == "FAIL"
    ):
        if not fallback_docx.is_file() or any(
            not _paths_match(
                attempt["call"]["arguments"].get("source_docx"), str(fallback_docx)
            )
            for attempt in continuation["attempts"]
        ):
            return _failure(
                "unavailable",
                "Word pagination continuation failed call did not use the retained fallback DOCX",
                host_capabilities=host_capabilities,
            )
        pagination = "libreoffice"
    routes = {"production": production, "pagination": pagination}
    if not isinstance(font_selection, dict):
        return _failure(
            "unavailable",
            "Base Preflight font_selection is required for document Preflight",
            word_routes=routes,
            host_capabilities=host_capabilities,
        )
    inputs = _runtime_inputs(
        python_value=python_value,
        shared_root=Path(shared_root).resolve(),
        word_pagination=pagination,
        pandoc_value=pandoc_value,
        latex_engine_value=latex_engine_value,
        libreoffice_value=libreoffice_value,
        word_font_value=word_font_value,
        install_missing=install_missing,
        network_access=network_access,
        font_selection=font_selection,
    )
    if inputs.get("status") == "FAIL":
        return {
            **inputs,
            "word_routes": routes,
            "host_capabilities": host_capabilities,
            "supply": [*inputs.get("supply", []), *report.get("supply", [])],
        }
    production_evidence = report["production"]["evidence"]
    pagination_evidence = (
        continuation["evidence"]
        if production == "pandoc"
        and pagination == "harness"
        and continuation
        and continuation["status"] == "PASS"
        else report["pagination"]["evidence"]
    )
    probe_pagination = pagination
    if production == "pandoc" and pagination == "harness" and (
        not pagination_evidence.get("source_docx")
        or Path(pagination_evidence["source_docx"]).resolve() != fallback_docx
        or not fallback_docx.is_file()
    ):
        probe_pagination = "prepare"
    cache_root = Path(shared_root) / "cache"
    cache_before = sum(path.stat().st_size for path in cache_root.rglob("*") if path.is_file()) if cache_root.exists() else 0
    selected_python = inputs.get(
        "python",
        str(Path(python_value).resolve() if python_value else Path(sys.executable).resolve()),
    )
    def fixed_probe() -> dict[str, Any]:
        selection = inputs["font_selection"]
        return _run_fixed_probe(
            python_value=selected_python, skill_root=skill_root,
            workspace_root=workspace, work_dir=work_dir,
            pandoc=inputs["pandoc"], latex_engine=inputs["latex_engine"],
            libreoffice=inputs["libreoffice"], font_selection=selection,
            font_aliases=list(dict.fromkeys((
                selection["family"], selection["word_family"],
                *WINDOWS_CJK_ALIASES.get(selection["candidate"], ()),
            ))),
            word_production=production, word_pagination=probe_pagination,
            host_docx=production_evidence.get("docx"),
            host_word_pdf=pagination_evidence.get("pdf"),
            host_word_source=pagination_evidence.get("source_docx"),
            cache_dir=cache_root / "tectonic", tectonic_only_cached=not network_access,
        )

    probe = fixed_probe()
    cache_after = sum(path.stat().st_size for path in cache_root.rglob("*") if path.is_file()) if cache_root.exists() else 0
    inputs["costs"]["cache_growth_bytes"] = max(0, cache_after - cache_before)
    inputs["costs"]["cache_bytes"] = cache_after
    result = {
        **probe,
        "word_routes": routes,
        "host_capabilities": host_capabilities,
        "selected_fonts": {
            **inputs["font_selection"],
            "latex_cjk_regular": inputs["font_selection"]["regular"],
            "latex_cjk_bold": inputs["font_selection"]["bold"],
            "word_cjk": inputs["font_selection"]["word_family"],
            "latin": "Times New Roman", "latin_monospace": "Courier New",
        },
        "font_selection": inputs["font_selection"],
        "font_license": inputs["font_selection"]["license"],
        "tools": {
            name: inputs[name] for name in ("pandoc", "latex_engine", "libreoffice")
        },
        "runtime": {
            "python": selected_python,
            "supply": inputs.get("python_supply", "reused_selected_python"),
        },
        "latex_cache": {
            "directory": str((cache_root / "tectonic").resolve()),
            "only_cached": not network_access,
        },
        "environment": {
            "network_access": network_access,
            "tectonic_cache_available": (
                (cache_root / "tectonic").is_dir()
                and any(path.is_file() for path in (cache_root / "tectonic").rglob("*"))
            ),
        },
        "supply": [*inputs.get("supply", []), *report.get("supply", [])],
        "costs": inputs["costs"],
    }
    if inputs.get("host_install_failure"):
        result["runtime"]["host_install_failure"] = inputs["host_install_failure"]
    if probe.get("font_candidate_rejected") is True:
        result["rejected_font_candidate"] = inputs["font_selection"]["candidate"]
    return result
