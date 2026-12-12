<!-- Boundary: Standalone Skill compatibility contract. It resolves frozen-engine reference conflicts without owning Catalyst UI, runtime, storage, protocols, or model routing. -->

# 冻结运行时覆盖合同

`scripts/presentation_engine/`、`references/presentation-engine/` 和 `assets/presentation-engine/` 共同组成带来源和许可记录的冻结生成内核；其中的 Strategist、Executor、模式、视觉标准和 SVG/PPTX 技术合同继续提供构图与导出能力，但其历史产品交互、目录名和调用方式不是 Catalyst PPT Pro 的当前权威。

发生冲突时，优先级固定为：`SKILL.md` → `references/generation-main-chain.md` 及当前外层合同 → 本覆盖合同 → 冻结参考。冻结参考不得反向覆盖更高层规则。

具体覆盖如下：

- 冻结 Strategist 中的 Confirm UI、二次确认或 `confirm_ui/*` 往返全部禁用。当前流程只接受 `intake_assessment.json`、用户一次确认后的 `presentation_spec.json` 及其正式门禁报告。
- 冻结文档中的 `skills/ppt-master`、`.ppt-master`、仓库根脚本和直接 `python scripts/...` 路径仅说明上游历史。当前确定性命令统一从 `scripts/render/catalyst_ppt_engine.py` 进入。
- Catalyst 适配器模式不读取 `confirm_ui/result.json`，也不读取 `~/.ppt-master/.env`；用户级回退配置只允许 `~/.catalyst-ppt-pro/.env`。旧路径仅保留给脱离适配器直接运行冻结内核的兼容场景，不能成为完整 Catalyst 生成链的证据。
- 冻结内核出现 `passed-with-warnings`、advisory warning 或“只要进程返回 0 即成功”的表述时，正式交付仍以当前门禁为准：未解决 warning 不得进入 receipt、导出或最终路由。
- 冻结参考提出的脚本生成正文、批量预建页面或绕过 author lease 的做法一律无效。可见正文只由主 Agent 在逐页租约内直接创作；确定性脚本只处理规划产物、校验、转换和导出。

冻结参考若仍要求不可用入口或与当前 Schema 冲突，必须停止并记录为兼容缺口，不得通过读取旧目录、伪造旧状态或跳过当前门禁来“兼容”。
