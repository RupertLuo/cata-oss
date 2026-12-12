<!-- Boundary: Human-readable Word result contract for A-share comparable-company reports; not renderer code, research prose, or the deterministic verifier. -->

# A 股可比公司 Word 交付规范

本文件与 `assets/docx-profile.yaml` 共同构成最终 Word 的格式合同，由 `documents` Skill 实现和复核。两者必须同步。

## 1. 边界

- 研究流程决定公司主体、证据、可比名单、判断和正文。
- profile 只决定表现形式；`documents` Skill 不生成或改写业务结论。
- 正式 Word 只用当前环境的 `documents` Skill 生成和修改。
- 验证脚本只报告确定性偏差；不得修正研究判断或掩盖错误。

## 2. 页面、封面和导航

- A4 纵向；上下左右 2.54cm；页脚距底边 1.27cm。
- 封面主标题居中、楷体/Times New Roman、24pt、加粗、深蓝；副标题 16pt、加粗、蓝色；日期段落水平居中，纯日期和带“报告日期：”前缀的日期使用相同封面日期样式。
- 封面只使用一个分页机制：在第一章一级标题段落自身设置 `pageBreakBefore=true`。不得新增空白段落并写 `pageBreak=true`，也不得用空白段落堆位置。
- 一级标题 14pt、二级标题 13pt，均为楷体/Times New Roman、加粗、蓝色，并使用真实 Word 大纲样式。
- 一级分析章节从新页开始。此类报告不生成独立目录页；导航依赖真实 Word 大纲标题，不用静态目录、TOC 字段或手工目录。

## 3. 正文

- 连续叙述正文：中文楷体，英文和数字 Times New Roman，12pt，两端对齐，首行缩进 2 个中文字符，1.5 倍行距，段前段后各 6pt。
- 标题、封面、表题、来源、列表和表格使用自己的结构规则，不套正文缩进。

## 4. 表格

- 表题在表格上方，居中，9.5pt、加粗、蓝色，段前段后各 4.75pt。
- 表内中文楷体，英文和数字 Times New Roman，10.5pt，单倍行距，段前段后 0，首行缩进 0。
- 表头深蓝底、白字、加粗、水平居中并重复。
- 全部单元格垂直居中；每行最小高度 0.7cm，使用 `atLeast`，允许多行内容自动增高。
- 表格宽度 158.75mm，最多 6 列；使用固定布局和显式列宽。单元格内边距为上/下 4pt、左/右 5pt；边框为 `single;4;B4C6D7`。正文首行白底、次行浅灰 `#F2F2F2`，此后交替。
- 先按列语义分类：代码、名称、年份、日期、状态、类别、阶段、单位、比例、金额和数量等短字段居中；理由、差异、风险、说明和来源等长文本左对齐。语义不明确时，去空白后最长正文单元格不超过 20 个可见字符的列居中，否则左对齐。
- 使用固定布局、明确列宽和重复表头；不得用固定精确行高截断文本。

### `documents` Skill 建表顺序

- 冻结 Markdown 中的每张表就是最终 Word 的准确矩阵，最多 6 列且不得有空单元格；缺失值写 `—` 或 `未披露`。宽表必须在内容批准前拆成多张表，Word 阶段不得删列或改写矩阵。
- 每张表的唯一 `表N：……` 表题和紧随表后的 `资料来源：……`/`数据来源：……` 必须已经在冻结 Markdown 中明确存在并通过内容批准；`documents` 只按原文物化，禁止在 Word 阶段猜测表题、从章节名派生标题或临时拼接来源行。
- 正式 Word 由 `documents` Skill 使用冻结 Markdown 一次性创建；不得由本 Skill 或临时脚本建表。发布到最终路径前必须回读全部单元格并与冻结 Markdown 矩阵逐项一致。
- 表格创建后，只修改已经存在的 table、row、cell 及单元格内 paragraph/run。不得先创建空表再追加 row/cell，也不得向已有行追加 cell；这种写法会把原有网格与新增网格叠加，造成空白列和表头文字、底色错位。
- 建表后由 `documents` Skill 核对行列数及所有单元格文本，并再次将 DOCX 单元格矩阵与冻结 Markdown 逐项比较；数量、尺寸、空值、错位或删列任一不一致都会阻止交付。
- 需要定位表格时，只使用 `documents` Skill 回读的结构快照及稳定的表格、行、列坐标，并逐格核对冻结 Markdown；不得通过统计日志文本中的 `tbl[` 次数推断表格序号。

### `documents` Skill 属性层级

- **table：** 写 `layout=fixed`、`width=158.75mm` 和 `border.all=single;4;B4C6D7`。
- **table-row：** 首行写 `header=true`；所有行写 `cantSplit=true` 和 `height=0.7cm`。不得写 `height.exact`。
- **table-cell：** 每列所有单元格一致写 `width`，使表格读回的 `colWidths` 为正数、列数匹配且合计等于 158.75mm；另写 `fill`、`valign=center`、`padding.top=80`、`padding.bottom=80`、`padding.left=100`、`padding.right=100` 及必要的单元格对齐。padding 数值单位为 twip。不得把 `verticalAlign`、`font.ea` 或 `font.latin` 当作 table-cell 属性；不得用 `font=KaiTi` 覆盖英文和数字字体。
- **单元格内 paragraph/run：** 在这里写 `font.ea=KaiTi`、`font.latin="Times New Roman"`、`size=10.5pt`、`align`、`firstLineIndent=0pt`、`spaceBefore=0pt`、`spaceAfter=0pt` 和 `lineSpacing=1x`；表头另写白字、加粗。
- 每次调用必须同时检查进程退出码、完整 JSON 的顶层 `success` 以及每个 `results[]` 项；任一项失败或响应无法解析时立即停止。禁止只检查进程退出码的临时包装脚本，禁止 `--best-effort`、`| head`、`| tail` 或捕获错误后继续交付。

## 5. 页码与交付门禁

- 封面之外的页脚使用居中的真实 `PAGE` 字段，9pt。
- 全文扫描页面、封面、独立目录禁用、字体、字号、正文段距、行距、标题大纲、表格、列对齐、单元格垂直居中、页码字段、批注、修订和隐藏文字。
- `documents` Skill 的最终结构回执是 Word 交付门禁：它逐项核对冻结 Markdown 与最终 Word 的表格矩阵，并校验最终 Word 的绝对路径与 SHA-256；内容矩阵必须完全一致。
- 随后运行本 Skill 的主体、证券代码、期间、币种、来源 URL、标题大纲、字段和全部表格行列/单元格检查。不得要求页面渲染、截图、contact sheet、视觉回执或修改后的重新渲染。本报告明确不生成目录；如产品未来启用目录，直接采用 `documents` 的原生 TOC 合同。
