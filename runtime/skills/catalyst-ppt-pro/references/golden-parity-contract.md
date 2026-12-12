<!-- Boundary: Standalone Skill quality-benchmark contract; defines brand-neutral quality parity evidence for PPT generation and template adaptation. It does not distribute customer templates or prescribe one brand's visual style. -->

# Golden Case 质量平价合同

## 1. 目的

Golden case 用来回答“完整成品是否保持获准参考的质量下限”，而不是
要求其他项目复制 golden 的品牌、坐标或构图。Golden 参考与当前目标模板必须分开：

- 目标模板决定品牌、Master/Layout、Logo、固定页眉页脚和内容安全区；它不决定内容页的
  证据数量、研究深度或完成度上限；
- golden profile 只决定跨品牌通用的完成度、信息密度、层级、构图多样性、编辑性和
  结构可靠性下限。

二者还必须与内容来源分开：当前主题材料和获准研究决定正文、事实、数字与页数。完整角色
分离遵循 [brand-richness-decoupling-contract.md](brand-richness-decoupling-contract.md)。

国泰海通量子计算长稿可作为私有开发 golden eval；发行包不包含其模板、Logo、正文或
渲染图，只携带通用门禁代码和无品牌阈值合同。

## 2. 适用时点

满足任一条件时要求 golden parity：

- 用户明确要求保持某个已批准成品或 PPT Master 等级；
- 既有成品迁入新的用户模板；
- 当前项目被用于验证 Skill 的发布候选质量。

## 3. Profile

`analysis/golden_parity_profile.json` schema 为
`catalyst.golden-parity-profile.v1`，至少包含：

- 带 SHA-256 的 `source_reference`，可以是私有评测项目、已批准PPTX或人工评审记录；
- `dimensions` 中每项明确的最低阈值；
- `role_exceptions`，只允许封面、目录、章节或结尾等结构页例外；
- `template_policy=brand-neutral`；
- 用户明确要求代表样页探索且 profile 声明 `representative_review_bound=true` 时，才提供 `approved_representative_review_sha256`；
- 禁止像素级复刻的 `non_goals`。

若用户同时提供目标模板和质量参考，profile 的 `source_reference` 只能指向获准的质量参考
或代表页批准记录；不得把目标模板的业务页复杂度当作 golden 阈值。模板较简洁、源 Layout
较少或品牌留白较大，均不得下调已经锁定的品牌中立阈值。

通用维度包括：

1. `quality_zero_warnings`：最终 SVG 质量报告 0 error / 0 warning；
2. `geometry_passed`：容器、边界、文字安全区和障碍物门禁通过；
3. `template_inheritance_passed`：有模板时原生继承门禁通过；
4. `visible_acceptance_ratio`：逐页字体、密度、精致度、模板 fidelity 通过比例；
5. `density_floor`：正文页非空白字符和文字单元下限；
6. `composition_diversity`：内容页构图签名的唯一比例与最长连续重复上限；
7. `editable_surface_ratio`：内容页具有文本/矢量/原生对象的比例；
8. `full_slide_raster_count`：整页位图数量必须为0；
9. `representative_review_bound`：全稿仍绑定用户确认的三类代表页；
10. `generation_route_inputs_fresh`：相关报告与当前源文件指纹一致。

## 4. 门禁语义

`golden-parity-gate` 重新读取当前项目的最终 SVG、deck plan、质量、几何、可见验收、
代表页和模板继承报告，计算实际值并输出
`analysis/golden_parity_report.json`。任何项目不得手工写 `passed`。

若 `analysis/golden_parity_profile.json` 不存在，门禁不读取或比较任何 golden，必须自行
输出 `status=not-applicable`、`reason=golden-parity-profile-not-provided` 并以成功返回码结束。
这只是适用性判定，不是降低质量门槛；profile 一旦存在，即使内容损坏、Schema错误或证据
缺失也必须失败，不能退回 `not-applicable`。调用方不得自行生成该状态或创建占位 profile。

门禁只比较阈值和结构，不比较：

- 品牌名称、Logo图像或主色；
- 页面绝对坐标逐像素一致；
- golden 的具体标题、正文、数字或图表类型；
- 所有页面使用同一种构图或表达方式。

这样可以阻止“昨天那种”质量回退，同时允许华泰、中金或企业模板保留自身风格。
如果现有 Layout 安全区无法承载阈值要求，应返回模板规划选择兼容或派生 Layout，而不是
返回 golden profile 降低密度、证据块或构图多样性。

## 5. 发布回归

发布候选至少需要两类证据：

1. 已知 golden 长 Deck：验证本次量子计算案例的质量与结构不回退；
2. 未见目标模板：使用不同 Master/Layout 图谱和品牌语言，验证通过同一迁移与 parity
   合同，证明实现没有写死国泰海通。

未见回归可以使用许可安全的合成模板，但必须与 golden 在 Master数、Layout结构、
封面/正文/结尾关系或品牌资产位置上至少存在两项实质差异。
