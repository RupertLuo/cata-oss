<!-- Boundary: Standalone Skill evidence-state contract. It defines deterministic gate interpretation and does not own Catalyst UI, persistence, runtime, or protocols. -->

# 证据状态合同

正式 receipt、导出和最终路由要求所有 Hard 检查为 `passed`，并且必须同时满足：报告 Schema 正确、目标阶段正确、`errors=0`、报告绑定的输入/输出路径位于项目内、文件清单完全一致、每个 SHA-256 与当前字节一致。warning 必须按 Soft/Advisory 分类；warning 不得单独阻断，也不得成为整页或整稿重跑的理由。进程返回码为 0 或历史 JSON 中写有 `passed` 都不能单独构成交付证据。

状态解释固定如下：

| 状态 | 含义 | 可进入正式下游 |
|---|---|---|
| `passed` | 全部 Hard 门槛通过、证据新鲜；可附已分类的 Soft/Advisory warning | 是 |
| `passed-with-warnings` | Hard 检查通过，但调用方尚未把 warning 分类为 Soft/Advisory | 分类后决定，不自动重跑 |
| `warning` / `partial` | 结果不完整或只具提示性 | 仅作 Advisory，不替代 Hard 证据 |
| `not-applicable` | 当前任务确实不适用，且门禁合同明确允许 | 仅限该门禁显式允许的分支 |
| `blocked` | 输入、权限、依赖或上游证据不足 | 否 |
| `failed` | 已检查且存在硬失败 | 否 |

`not-applicable` 不能由调用方自行降级生成；必须由拥有该规则的门禁重新计算原因。缓存或 closeout receipt 只有在命令指纹、全部输入字节树和全部输出字节树均未变化时才可复用。任何上游文件、模板、SVG、notes、计划、报告、conversion trace、PPTX 或 clean base 变化都会使绑定它的下游证据失效。

Hard 包括文件损坏、缺页或截断、明显重叠/溢出、事实/数字/单位/期间/来源错误、模板继承失败、不可编辑、receipt/hash 不一致和未修改页变化；实际导出中的转换差异只有在肉眼可见并破坏语义、可读性、边界或原生可编辑性时才是 Hard。Soft 是用户可见且可在约两分钟内局部修复的轻微格式问题，只允许局部修一次；若只能重跑才可能改善，向用户披露并交由用户决定。Advisory 是用户不可见或不影响交付的问题，包括冗余 DrawingML/SVG 标记、等价格式属性和不改变渲染或编辑性的结构清理建议，记录后继续，禁止触发页面 reopen 或后缀级联。首页、逐页预完成、最终 SVG 与 postflight 报告都执行同一分类，不再要求机械零 warning。
