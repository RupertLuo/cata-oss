#!/usr/bin/env python3
# Boundary: source-only PPT Pro packaging and clean-process startup regression tests; owns no runtime behavior.
"""
Boundary: source-only private Skill packaging regression test. It verifies the
declared presentation-engine Python closure and owns no runtime behavior,
protocol, storage, model routing, or presentation content.
"""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
import tempfile
import tomllib
import unittest
import venv
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
SCRIPTS_ROOT = SKILL_ROOT / "scripts"
ENGINE_PREFIX = "scripts/presentation_engine/"


def _module_name(path: Path) -> str:
    parts = list(path.relative_to(SCRIPTS_ROOT).with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def _local_module_path(
    module: str,
    source_modules: dict[str, str],
) -> str | None:
    candidates = [module]
    if not module.startswith("presentation_engine."):
        candidates.append(f"presentation_engine.{module}")
    for candidate in candidates:
        if candidate in source_modules:
            return source_modules[candidate]
    return None


class RuntimeImportClosureTests(unittest.TestCase):
    def test_router_uses_the_host_python_even_when_path_selects_another(self) -> None:
        """A login shell must not replace the host's isolated dependency stack."""
        with tempfile.TemporaryDirectory(prefix="ppt host python ") as raw:
            root = Path(raw)
            venv.EnvBuilder(with_pip=False).create(root)
            managed = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            environment = os.environ.copy()
            environment["CATALYST_PYTHON_PATH"] = str(managed)
            environment["PYTHONDONTWRITEBYTECODE"] = "1"
            environment.pop("PYTHONPATH", None)
            result = subprocess.run(
                [sys.executable, str(SCRIPTS_ROOT / "render/catalyst_ppt_engine.py"), "--doctor"],
                cwd=root,
                env=environment,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            report = json.loads(result.stdout)
            actual = Path(report["interpreter"]["executable"])
            self.assertEqual(managed.parent.resolve() / managed.name, actual.parent.resolve() / actual.name)
            self.assertFalse(report["core_ready"])
            self.assertEqual(1, result.returncode)

    def test_router_rejects_an_invalid_host_python_without_falling_back(self) -> None:
        environment = os.environ.copy()
        environment["CATALYST_PYTHON_PATH"] = "missing-host-python"
        result = subprocess.run(
            [sys.executable, str(SCRIPTS_ROOT / "render/catalyst_ppt_engine.py"), "--command-manifest"],
            env=environment,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("CATALYST_PYTHON_PATH", result.stderr)

    def test_ephemeral_regression_roadmap_is_not_a_production_input(self) -> None:
        roadmap = REPO_ROOT / "PPT_PRO_REGRESSION_ROADMAP.md"
        self.assertFalse(
            roadmap.exists(),
            "Point-in-time regression status must not ship as a current production input",
        )

    def test_every_router_script_starts_in_a_clean_process(self) -> None:
        """Exercise real script startup without another test's import paths."""
        engine = SKILL_ROOT / "scripts/render/catalyst_ppt_engine.py"
        environment = os.environ.copy()
        environment.pop("PYTHONPATH", None)
        environment["PYTHONDONTWRITEBYTECODE"] = "1"
        with tempfile.TemporaryDirectory() as raw:
            manifest_result = subprocess.run(
                [sys.executable, str(engine), "--command-manifest"],
                cwd=raw,
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                timeout=15,
            )
            self.assertEqual(0, manifest_result.returncode, manifest_result.stdout)
            manifest = json.loads(manifest_result.stdout)
            scripts = sorted(
                {
                    str(command["script"])
                    for command in manifest.get("commands", [])
                    if isinstance(command, dict) and command.get("script")
                }
            )
            self.assertGreaterEqual(len(scripts), 50)
            failures: dict[str, str] = {}
            for relative in scripts:
                script = SKILL_ROOT / relative
                self.assertTrue(script.is_file(), relative)
                result = subprocess.run(
                    [sys.executable, str(script), "--help"],
                    cwd=raw,
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                    timeout=15,
                )
                if any(
                    marker in result.stdout
                    for marker in ("Traceback", "ModuleNotFoundError", "ImportError")
                ):
                    failures[relative] = result.stdout
            self.assertEqual({}, failures, "router script startup failures")

    def test_doctor_renders_in_a_clean_process(self) -> None:
        """The real Doctor must retain engine imports through its lazy probe."""
        environment = os.environ.copy()
        environment.pop("PYTHONPATH", None)
        environment["PYTHONDONTWRITEBYTECODE"] = "1"
        with tempfile.TemporaryDirectory() as raw:
            result = subprocess.run(
                [sys.executable, str(SCRIPTS_ROOT / "render/catalyst_ppt_engine.py"), "--doctor"],
                cwd=raw,
                env=environment,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        report = json.loads(result.stdout)
        rendering = report["rendering"]
        self.assertEqual("passed", rendering["status"], rendering)
        self.assertEqual({"width": 64, "height": 36}, rendering["dimensions"])

    def test_every_skill_runtime_file_is_declared(self) -> None:
        manifest = tomllib.loads(
            (SKILL_ROOT / "catalyst-skill.toml").read_text(encoding="utf-8")
        )
        runtime = manifest["runtime"]
        scripts = runtime.get("scripts", {})
        declared_files = set(runtime["files"])
        declared_files.update(scripts)
        for script in scripts.values():
            declared_files.update(script.get("files", []))
        declared_files.update({"SKILL.md", "catalyst-skill.toml"})

        source_files = {
            path.relative_to(SKILL_ROOT).as_posix()
            for path in SKILL_ROOT.rglob("*")
            if path.is_file()
            and "__pycache__" not in path.parts
            and path.suffix != ".pyc"
        }
        self.assertEqual(
            set(),
            source_files - declared_files,
            "Skill source files missing from catalyst-skill.toml runtime closure",
        )

    def test_declared_presentation_engine_python_imports_are_packaged(self) -> None:
        manifest = tomllib.loads(
            (SKILL_ROOT / "catalyst-skill.toml").read_text(encoding="utf-8")
        )
        runtime = manifest["runtime"]
        source_modules = {
            _module_name(path): path.relative_to(SKILL_ROOT).as_posix()
            for path in (SCRIPTS_ROOT / "presentation_engine").rglob("*.py")
        }
        missing: dict[str, dict[str, set[str]]] = {}

        for entrypoint, selected in runtime.get("scripts", {}).items():
            declared_files = set(runtime["files"])
            declared_files.add(entrypoint)
            declared_files.update(selected.get("files", []))
            entrypoint_missing: dict[str, set[str]] = {}

            for declared_path in sorted(declared_files):
                if not (
                    declared_path.startswith(ENGINE_PREFIX)
                    and declared_path.endswith(".py")
                ):
                    continue
                source_path = SKILL_ROOT / declared_path
                tree = ast.parse(source_path.read_text(encoding="utf-8"))
                current_module = _module_name(source_path)
                current_package = current_module.split(".")[:-1]

                for node in ast.walk(tree):
                    imported_modules: list[str] = []
                    if isinstance(node, ast.Import):
                        imported_modules.extend(alias.name for alias in node.names)
                    elif isinstance(node, ast.ImportFrom):
                        if node.level:
                            parent_count = node.level - 1
                            anchor = (
                                current_package[: len(current_package) - parent_count]
                                if parent_count
                                else current_package
                            )
                            base = ".".join(
                                [*anchor, *(node.module or "").split(".")]
                            ).rstrip(".")
                        else:
                            base = node.module or ""
                        if base:
                            imported_modules.append(base)
                            imported_modules.extend(
                                f"{base}.{alias.name}" for alias in node.names
                            )

                    for imported_module in imported_modules:
                        local_path = _local_module_path(imported_module, source_modules)
                        if local_path and local_path not in declared_files:
                            entrypoint_missing.setdefault(declared_path, set()).add(
                                local_path
                            )
            if entrypoint_missing:
                missing[entrypoint] = entrypoint_missing

        self.assertEqual(
            {},
            missing,
            "presentation-engine runtime imports missing from catalyst-skill.toml",
        )


if __name__ == "__main__":
    unittest.main()
