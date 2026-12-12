# Boundary: Skill-local prompt template; owns the relationship-diagram image prompt, not fact extraction, professional judgment, provider selection, model transport, or artifact storage.

# 通用图像生成提示模板

每次生图都从本模板填充。删除不适用的可选区块，但不得删除事实锁、禁止项或验收要求。

```text
Use case: infographic-diagram
Asset type: audit-grade corporate relationship diagram for professional financial and legal review

Primary request:
生成一张专业、克制、可审阅的【股权/基金/交易】架构图。它是事实图，不是概念插画。严格按照下方可见文字账本和连线账本排版；禁止自行补充、改写、翻译、缩写、推断或省略任何主体、比例、日期、来源、关系和限制。

Canvas and composition:
- 【16:9 横版 / 4:3 横版】
- 纯白背景，四周充足留白，层级从上到下，节点对齐，连续正交连接线
- 标题居中；事实节点区占主要画面；底部为紧凑但清晰的数据口径说明

Style:
- 中国专业投行、审计和法律尽调材料中的严谨结构图风格
- 深灰黑文字、深灰蓝关系线、白底细边框节点
- 目标公司为唯一深蓝底白字主节点；长尾股东仅使用金色细边框

Typography — mandatory default:
- 所有中文汉字和中文标点使用楷体（KaiTi / STKaiti / Kaiti SC）
- 所有英文字母、阿拉伯数字、日期、百分比和英文标点使用 Times New Roman
- 中英数字混排时按字符类别切换字体；不得把整个文本框统一渲染为单一字体
- 字形端正、清晰、高可读；标题、节点、比例、来源和脚注全部遵守同一字体规则

Visible text ledger — render every entry verbatim:
【粘贴 T/S/C/D/L/X/N 编号的可见文字账本】

Edge ledger — render every relationship exactly:
【粘贴 E/U 编号的连线账本】

Facts lock:
- 节点数量必须与账本完全相同
- 每个名称、数字、百分号、日期、标点和“待核实”字样必须逐字一致
- 一个节点只能连接到连线账本指定的直接上级
- 间接关系不得画成直接关系；待核实关系不得添加确定性连线
- 不得生成账本之外的公司、人名、比例、标签、箭头、图例或结论

Layout rules:
【粘贴本次图型适用的固定区块顺序、母线、分组和换行要求】

Avoid:
人物、照片、建筑、地图、logo、图标、装饰插画、3D、等距视图、随意手写风格、艺术字、仿宋、极细字体、发光、玻璃拟态、营销海报、大面积渐变、水印、二维码、无关脚注、断线、交叉误导、文本裁切、乱码、近形字替换；中文不得替换为宋体或黑体，英文和数字不得替换为无衬线体。

Final self-check before returning the image:
逐项比对可见文字账本和连线账本，并检查中文是否为楷体、英文和数字是否为 Times New Roman。若无法准确呈现某项，不要自行改写或猜测。
```

## 修正提示模板

只在首次生成图已经作为最近一张参考图时使用：

```text
仅修正下面列出的账本不一致，其余所有文字、数字、节点、位置、配色和连线保持不变：
【列出错误账本编号、当前错误、应为的逐字文本或关系】

再次执行全图事实检查：未列入修正清单的内容不得发生任何变化；不得新增主体、标签、关系、装饰或水印。
```
