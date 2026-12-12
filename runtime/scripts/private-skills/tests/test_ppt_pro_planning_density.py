"""Compiler defaults must satisfy the same profile floor as the readiness gate."""
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'skills/catalyst-ppt-pro'))
from scripts.presentation_engine.project_manager import compile_semantic_slide
from scripts.validate.scale_readiness_gate import validate_finance_density_budget


class PlanningDensityTests(unittest.TestCase):
    def raw(self):
        return {'role': 'content', 'title': '估值情景', 'key_message': '先核实条件',
                'page_necessity': '确定下一步', 'visual_or_data_plan': '估值对照表',
                'page_rhythm': 'dense', 'transition_to_next': '讨论风险',
                'primary_evidence': {'carrier': '估值表', 'fact_ids': ['F1', 'F2']},
                'supporting_evidence': [{'fact_ids': ['F3']}, {'fact_ids': ['F4']}],
                'content_surface': {'evidence_blocks': ['情景表'], 'numeric_anchors': [],
                    **{key: '由模型决定' for key in ('logic_line', 'claim', 'so_what', 'takeaway',
                                                   'layout_rationale', 'composition_signature')}}}

    def compile(self, raw, scenario='估值与并购交易'):
        return compile_semantic_slide(raw, index=1, density='finance-dense',
                                      usable_fact_ids={'F1', 'F2', 'F3', 'F4'}, spec={'scenario': scenario})[0]

    def failures(self, slide):
        return validate_finance_density_budget(slide['density_budget'], {'F1','F2','F3','F4'},
                   set(slide['supporting_fact_ids']), spec={'scenario': '估值与并购交易'}, slide=slide)[0]

    def test_valuation_compiles_four_available_facts_and_passes_same_gate(self):
        raw = self.raw(); before = copy.deepcopy(raw)
        slide = self.compile(raw)
        self.assertEqual(raw, before)
        self.assertEqual(slide['density_budget']['quantitative_facts_min'], 4)
        self.assertEqual(slide['density_budget']['quantitative_fact_ids'], ['F1','F2','F3','F4'])
        self.assertEqual(self.failures(slide), [])

    def test_missing_evidence_still_fails_without_inventing_ids(self):
        raw = self.raw(); raw['primary_evidence']['fact_ids'] = ['F1']
        slide = self.compile(raw)
        self.assertEqual(len(slide['density_budget']['quantitative_fact_ids']), 3)
        self.assertTrue(self.failures(slide))

    def test_explicit_invalid_budget_is_not_silently_relaxed(self):
        raw = self.raw(); raw['density_budget'] = {'quantitative_facts_min': 2}
        self.assertTrue(self.failures(self.compile(raw)))

    def test_other_profile_keeps_existing_three_fact_default(self):
        slide = self.compile(self.raw(), '行业研究')
        self.assertEqual(slide['density_budget']['quantitative_facts_min'], 3)
        self.assertEqual(len(slide['density_budget']['quantitative_fact_ids']), 3)


if __name__ == '__main__':
    unittest.main()
