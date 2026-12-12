<!-- Boundary: Standalone Skill typography contract; defines finance-PPT font routing and readable size floors, not Catalyst UI or Runtime policy. -->

# 金融 PPT 字体与字号契约

## 1. 默认字体

未收到用户、品牌手册或参考模板的明确覆盖要求时，所有新生成 PPTX 使用：

- 中文、中文标点及其他东亚文字：逻辑字体为楷体；macOS 实际写入 `Kaiti SC`，Windows 实际写入 `KaiTi`；
- 英文、阿拉伯数字、公式符号、币种缩写和英文标点：`Arial`；
- SVG 默认栈为 `Arial, "Kaiti SC", STKaiti, KaiTi`，确保 Chromium 预览使用本机真实楷体而不是把 `KaiTi` 回退成 Verdana；
- PPTX Theme 的 major/minor Latin 均为 `Arial`，major/minor East Asian 使用当前桌面系统的真实楷体名（macOS `Kaiti SC`、Windows `KaiTi`）；
- 混合中英文文本必须依靠 East Asian / Latin 字体槽位并按文字脚本输出 run，禁止把整段混合文本统一写成 Calibri、Arial 或单一楷体别名；SVG 可以继续保留一个语义 `<text>`，导出器负责在同一个可编辑 PowerPoint 文本框内部确定性拆分 OOXML run；
- 编辑或继承外部参考 PPTX 时，Theme 声明不能替代实际文本检查：凡同一文本框内包含中文与英文/数字，必须在导出结果中按文字脚本拆分 run，并显式或通过正确 Theme token 写入当前系统的中文楷体与英文/数字 `Arial`；不得为满足字体门禁而拆成多个文本框；
- OOXML 字体主题 token 必须与槽位匹配：`a:latin` 只能使用 `+mj-lt/+mn-lt`，`a:ea` 只能使用 `+mj-ea/+mn-ea`，不得把中文东亚槽误指向 `+mn-lt`；
- `Calibri`、`Calibri Light` 及系统偶然回退字体不得出现在新生成文件中。
- 正文、表格和图表中的金融关键 token（包括 `EBITDA`、`FCF`、`ASP`、`EV/EBITDA`、`MOIC`、`IRR`、带百分号的变化箭头及附着于中文/英文的 `≤/≥`）必须作为完整视觉单元显示；不得在 token 内部换行、截断或把 `%`、运算符、字母落到下一行。对这类文本使用足够宽的显式 `data-pptx-frame`，不能依赖导出器的自动宽度估算。

用户给出参考 PPTX 时，先继承参考文件的字体主题；参考文件未明确字体或需要从零生成时，再使用上述默认值。

### `spec_lock.md` 精确写法

`spec_lock.md` 的 `typography` 行是机器数据，不是带单位的说明文字。1280×720 新建项目采用默认中英文字体时，至少写成：

```markdown
## typography
- font_family: Arial, "Kaiti SC", STKaiti, KaiTi
- latin_family: Arial
- east_asian_family: Kaiti SC
- body: 16
- title: 36
```

`body`、`title` 及其他字号角色只能写无单位数字；禁止写 `16px`、`36 px` 或其他带单位值。混合字体使用逗号分隔的字体栈和明确的 Latin / East Asian 覆盖；禁止写成 `KaiTi / Arial`、自然语言说明或临时占位值。上例为 macOS 锁；Windows 生成时 `east_asian_family` 为 `KaiTi`。SVG 中实际使用的每个 `font-family` 必须能映射到上述已锁定字体成员。

## 2. 1280×720 默认字号

| 角色 | 目标 | 硬下限 |
| --- | ---: | ---: |
| 封面标题 | 44–52px | 40px |
| 常规内容页标题 | 34–36px | 28px；低于34px必须记录例外理由 |
| 页面副标题 | 16–18px | 15px |
| 分区标题 / 主标签 | 18–22px | 16px |
| 正文 | 15–17px；中位数低于13px提示优化 | 12.5px |
| 图表与表格关键标签 | 13–15px | 12px |
| 来源、口径与脚注 | 10–11px | 9px |

先缩短文案、重组层级或换版式，再缩小字号。正文中位数 12.5–13px 属于可交付但低于目标的提示区间，不得仅为跨过 13px 触发整页返工；低于 12.5px 才是 Hard。不得为了维持单页而把正文压到11px左右。

## 3. PowerPoint 感而非网页感

- 一页只能有一个主构图；卡片、胶囊、标签和右侧深色栏均是辅助元素，不能成为默认页面骨架。
- 禁止连续页面重复“标题 + KPI卡片 + 三列卡片 + 右侧栏 + 底部结论条”。
- 产业链、时间河、价值桥、坐标、矩阵、所有权树、因果脊柱等结构必须在画布上形成真实阅读动线，而不是把段落装进组件。
- 高密度通过更多可扫描的语义单元、数字锚点和证据连接实现，不通过小字长段落实现。
- 参考模板存在时，以参考模板的页面轮廓、字号比例、留白节奏和强调语言为视觉事实来源。

## 4. 出口门禁

最终 PPTX 必须同时检查：

1. Theme 中 Latin / East Asian 字体槽位；
2. Slide XML 中显式 run 字体是否绕开 Theme、混合文字是否拆分 run、Theme token 是否写入正确槽位；当 SVG 只声明一个脚本字体时，导出器只能从当前 `spec_lock.md` 的唯一匹配字体对补齐另一槽，匹配歧义时必须失败而非猜测；
3. 每页实际主标题字号和正文中位字号；
4. 单行标题、字体替换、溢出和全尺寸可读性；
5. 最终渲染是否出现网页组件化、重复侧栏或同形卡片阵列。

当模板继承计划声明 `theme_policy=preserve-source` 时，字体门禁执行三方锁定：源模板 Theme、`spec_lock.md` 与导出 PPTX 的 major/minor Latin、East Asian 字体必须一致，complex-script 槽位在源模板与成品之间也必须一致。不得先把 `spec_lock.md` 改成另一字体，再以“成品符合规格”为由掩盖模板字体漂移；任何明确字体覆盖必须先改变获准的模板策略，而不是绕过三方比较。

使用 `scripts/validate/visual_typography_gate.py` 执行确定性字体与字号检查；正式 `refinement-closeout` 在 PPTX 导出后强制生成 `analysis/visual_typography_report.json`，最终生成路由必须针对 receipt 绑定的当前 PPTX、`spec_lock.md`、模板继承计划和源模板重新计算，不能只相信报告中的 `passed`。同时使用 `scripts/validate/financial_text_integrity_gate.py` 在 SVG 作者源阶段检查金融关键 token 的显式原生文本框；人工全尺寸视觉复核仍然可以阻断交付。
