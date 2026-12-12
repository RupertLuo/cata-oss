# Boundary: Private Product Skill test; verifies deterministic information-request JSON validation without exercising professional judgment or document generation.

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


SCRIPT = (
    Path(__file__).resolve().parent.parent
    / "scripts"
    / "validate_information_request_data.py"
)
SPEC = importlib.util.spec_from_file_location("validate_information_request_data", SCRIPT)
assert SPEC and SPEC.loader
VALIDATOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATOR)


class InformationRequestDataValidatorTests(unittest.TestCase):
    def write_payload(self, payload: object) -> Path:
        temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(temporary_directory.cleanup)
        directory = Path(temporary_directory.name)
        path = directory / "information-request-data.json"
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def valid_payload(self) -> dict[str, object]:
        return {
            "schemaVersion": 1,
            "mode": "supplement-revision",
            "requests": [
                {
                    "proposalKey": "governance-records",
                    "sectionRefs": ["a" * 32],
                    "checklistLinks": [
                        {"itemRef": "b" * 32, "relationship": "partial"}
                    ],
                    "subject": "公司治理文件",
                    "requestedMaterials": ["补充完整会议决议"],
                    "verificationPurpose": "核对公司治理程序完整性",
                    "priority": "a",
                    "coverageBasis": "partial",
                    "changeFromPrevious": "modified",
                    "recommendedAction": "keepOpen",
                    "responseMaterialRefs": ["c" * 32],
                    "rationale": "已收到部分文件，但核查目的尚未完成。",
                }
            ],
        }

    def test_accepts_a_schema_conforming_payload(self) -> None:
        errors = VALIDATOR.validate(
            self.write_payload(self.valid_payload()),
            SCRIPT.parent.parent / "references" / "information-request-data.schema.json",
            "supplement-revision",
        )
        self.assertEqual(errors, [])

    def test_rejects_old_shape_invalid_enum_duplicate_key_and_wrong_mode(self) -> None:
        payload = self.valid_payload()
        payload["mode"] = "initial-draft"
        requests = payload["requests"]
        assert isinstance(requests, list)
        duplicate = dict(requests[0])
        duplicate["changeFromPrevious"] = "updated"
        requests.append(duplicate)
        payload["informationRequests"] = []
        errors = VALIDATOR.validate(
            self.write_payload(payload),
            SCRIPT.parent.parent / "references" / "information-request-data.schema.json",
            "supplement-revision",
        )
        joined = "\n".join(errors)
        self.assertIn("additional property is forbidden", joined)
        self.assertIn("outside the published enum", joined)
        self.assertIn("duplicate proposalKey", joined)
        self.assertIn("expected 'supplement-revision'", joined)


if __name__ == "__main__":
    unittest.main()
