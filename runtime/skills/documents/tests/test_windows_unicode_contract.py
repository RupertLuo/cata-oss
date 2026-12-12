from pathlib import Path
import unittest


SKILL_ROOT = Path(__file__).resolve().parents[1]


class WindowsUnicodeContractTest(unittest.TestCase):
    def test_skill_defines_windows_unicode_authoring_contract(self) -> None:
        skill = (SKILL_ROOT / "SKILL.md").read_text(encoding="utf-8")

        required_phrases = (
            "Windows / PowerShell Unicode-safe authoring",
            "`apply_patch`",
            "single-quoted PowerShell here-string",
            "`python -c`",
            "UTF-8 without BOM",
            "separate UTF-8 Markdown, text, or JSON file",
        )
        for phrase in required_phrases:
            self.assertIn(phrase, skill, f"SKILL.md is missing required Windows contract: {phrase}")

    def test_create_edit_guide_contains_literal_utf8_fallback(self) -> None:
        guide = (SKILL_ROOT / "tasks" / "create_edit.md").read_text(encoding="utf-8")

        required_phrases = (
            "@'",
            "'@",
            "[System.Text.UTF8Encoding]::new($false)",
            "[System.IO.File]::WriteAllText",
            "double-quoted here-string",
            "`Set-Content`",
            'read_text(encoding="utf-8")',
        )
        for phrase in required_phrases:
            self.assertIn(phrase, guide, f"create_edit.md is missing safe fallback detail: {phrase}")


if __name__ == "__main__":
    unittest.main()
