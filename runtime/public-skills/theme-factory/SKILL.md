---
# Boundary: Internal composed support Skill / theme-factory; owns theme-token selection and mapping, not a user-facing Production workflow, renderer runtime, registry, server, or UI.
name: theme-factory
description: >-
  Use when 用户需要为 slides、docs、reports、HTML 等产物选择、应用或创建一致的主题，包括颜色、字体、层级和视觉语气；包内提供 10 套预设主题及只读 showcase。不用于改写业务内容或在没有产物结构时声称主题已经应用。
---

# Theme Factory Skill

<!-- delivery-profile-contract:start -->
## 交付格式合同

默认交付为主题 YAML。执行前读取 `assets/delivery-profile.yaml` 与 `assets/theme-profile.yaml`；字体、颜色、间距、边框、图表和表格 token 只以 YAML 为准。主题定义只描述可复用视觉系统，不生成或改写业务内容。

`examples/format-fixture.yaml` 只用于验证 token 与组件映射，不是客户内容样本或 Golden Output。
<!-- delivery-profile-contract:end -->

## Goal and boundary

Apply a coherent, reviewable visual system to an existing or planned artifact while preserving its content, data and semantic structure. Theme choice is a design decision, not evidence that a file was updated. Only claim application after the actual artifact was changed and visually checked.

The package owns the ten theme specifications and `theme-showcase.pdf`; it does not own a renderer or future runtime API. If the artifact cannot be edited, deliver the selected tokens and application map, not a fictitious themed file.

## Inputs and delivery

Confirm artifact type, audience, tone, brand constraints, accessibility/contrast needs, existing fonts and desired preset/custom direction. Deliver the chosen theme, token table, component/slide mapping, exceptions and visual-QA result. Keep the showcase unchanged.

This skill provides a curated collection of professional font and color themes themes, each with carefully selected color palettes and font pairings. Once a theme is chosen, it can be applied to any artifact.

## Purpose

To apply consistent, professional styling to presentation slide decks, use this skill. Each theme includes:
- A cohesive color palette with hex codes
- Complementary font pairings for headers and body text
- A distinct visual identity suitable for different contexts and audiences

## Usage Instructions

To apply styling to a slide deck or other artifact:

1. **Show the theme showcase**: Display the `theme-showcase.pdf` file to allow users to see all available themes visually. Do not make any modifications to it; simply show the file for viewing.
2. **Ask for their choice**: Ask which theme to apply to the deck
3. **Wait for selection**: Get explicit confirmation about the chosen theme
4. **Apply the theme**: Once a theme has been chosen, apply the selected theme's colors and fonts to the deck/artifact

## Themes Available

The following 10 themes are available, each showcased in `theme-showcase.pdf`:

1. **Ocean Depths** - Professional and calming maritime theme
2. **Sunset Boulevard** - Warm and vibrant sunset colors
3. **Forest Canopy** - Natural and grounded earth tones
4. **Modern Minimalist** - Clean and contemporary grayscale
5. **Golden Hour** - Rich and warm autumnal palette
6. **Arctic Frost** - Cool and crisp winter-inspired theme
7. **Desert Rose** - Soft and sophisticated dusty tones
8. **Tech Innovation** - Bold and modern tech aesthetic
9. **Botanical Garden** - Fresh and organic garden colors
10. **Midnight Galaxy** - Dramatic and cosmic deep tones

## Theme Details

Each theme is defined in the `themes/` directory with complete specifications including:
- Cohesive color palette with hex codes
- Complementary font pairings for headers and body text
- Distinct visual identity suitable for different contexts and audiences

## Application Process

After a preferred theme is selected:
1. Read the corresponding theme file from the `themes/` directory
2. Apply the specified colors and fonts consistently throughout the deck
3. Ensure proper contrast and readability
4. Maintain the theme's visual identity across all slides

## Create your Own Theme
To handle cases where none of the existing themes work for an artifact, create a custom theme. Based on provided inputs, generate a new theme similar to the ones above. Give the theme a similar name describing what the font/color combinations represent. Use any basic description provided to choose appropriate colors/fonts. After generating the theme, show it for review and verification. Following that, apply the theme as described above.
