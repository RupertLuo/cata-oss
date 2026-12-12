<!-- Boundary: Company-research HTML/PDF delivery guidance; owns format and visual QA rules, not rendering runtime, browser implementation, or research judgment. -->
# HTML 与 PDF 交付

## 一、单一内容源

最终 HTML 必须来自已通过内容门禁的同一份 evidence-backed master。视觉组件只能重组和表达内容，不得改写数字、结论、`source_id` 或引用关系。

## 二、页面语义

按 `assets/html-profile.yaml` 的 required sections 生成稳定语义区域。每个 section 使用唯一锚点，目录可跳转；关键表格、图表和来源项具有可读标题和说明。

生成前必须读取并复制 `templates/report.html` 作为正式 HTML 的结构和视觉起点。模板中的 `{{...}}` 只是作者标记，不是模板引擎合同；必须用已批准 master 的对应内容替换，删除不适用的条件章节及目录项，最终文件不得残留任何作者标记。

模板只固定白底、深蓝主色、金色点缀、衬线研报排版、封面、目录、章节标题、KPI、判断卡、表格、状态标签、提示框、证据覆盖和打印规则。不得复制模板来源样例中的公司名称、数字、日期、判断、来源或其他事实内容。

## 三、自包含与安全

- CSS 与必要脚本内嵌；图片使用 data URI、inline SVG 或随包相对路径。
- 全局字体栈固定为 `"Times New Roman", "KaiTi", "Kaiti SC", "STKaiti", serif`：英文、拉丁缩写和数字优先使用 Times New Roman，中文因字形缺失自动回退到楷体。不得用 Google Fonts、在线字体或运行时字体下载替换。
- 禁止作者机器的绝对路径和 `file://` 资源。
- 不依赖运行时 CDN 才能显示核心内容。
- 不包含 token、cookie、本地目录、调试日志或用户未授权的敏感材料。

## 四、打印与 PDF

HTML 必须包含打印样式，控制分页、表格表头重复、图表缩放和页边界。用户要求 PDF 时，从同一 HTML 通过浏览器打印生成；不得另建内容分叉。

## 五、视觉 QA

在 macOS 和 Windows 可用的目标浏览器环境中验证首屏、目录、所有章节、表格、图表、脚注、来源台账、窄屏状态、打印预览和最终 PDF 每一页。

要求无水平溢出、裁切、重叠、孤行标题、破损资源或不可读小字；浏览器控制台无错误，所有内部锚点和外部来源链接可用。只有最终同一份 HTML/PDF 完成检查后，才能标记 `client_ready`。
