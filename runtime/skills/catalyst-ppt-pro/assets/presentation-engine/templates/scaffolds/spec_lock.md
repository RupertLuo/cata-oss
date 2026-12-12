<!-- catalyst-ppt-pro-schema: spec-lock/v1 -->
<!-- Boundary: PPT Pro execution-lock scaffold consumed by the Skill planning workflow. -->
<!-- Fill the existing sections and keys only. Legal enums: communication.consumption_mode=text|balanced|presentation; mode.mode=pyramid|narrative|instructional|showcase|briefing|custom; page_rhythm values=anchor|dense|breathing; pptx_structure.mode=flat|structured. Do not add prose or new H2 sections. -->
# Execution Lock

## canvas
- viewBox: {{VIEWBOX}}
- format: {{CANVAS_NAME}}

## communication
- audience:
- communication_intent:
- audience_outcome:
- core_message:
- delivery_context:
- artifact_afterlife:
- consumption_mode: balanced

## mode
- mode: briefing

## visual_style
- visual_style: professional-finance

## colors
- bg: #FFFFFF
- primary: #17324D
- accent: #2E6F95
- text: #17212B

## typography
- font_family: Arial, KaiTi
- latin_family: Arial
- east_asian_family: KaiTi
- body: 16
- title: 36

## content_header
- scope: flat-content-pages
- variant: main-title-only
- title_area: 64,40,1152,104
- title_anchor: 64,76
- title_id_prefix: pptx-title-
- title_font_family: Arial, KaiTi
- title_font_size: 36
- title_line_height: 43.2
- title_font_weight: 700
- title_color: #17212B
- rule_shape: rect
- rule_id_prefix: pptx-title-rule-
- rule_geometry: 64,112,1152,2
- rule_color: #17212B
- max_lines: 1
- subtitle: forbidden
- eyebrow: forbidden
- title_zone_page_number: forbidden

## icons
- library: tabler-outline
- inventory: none
- stroke_width: 2

## page_rhythm
- P01: anchor

## pptx_structure
- mode: flat

## forbidden
- Mixing icon libraries
- `mask`, `<style>`, `class`, external CSS, `<foreignObject>`, `textPath`, `@font-face`, `<animate*>`, `<set>`, `<script>` / event attributes, `<iframe>`
- HTML named entities in text; write typography as raw Unicode and escape XML reserved characters
