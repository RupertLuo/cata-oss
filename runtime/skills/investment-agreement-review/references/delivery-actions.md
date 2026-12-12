<!-- Boundary: Investment-agreement-review derivative-delivery contract; defines safe execution and provenance, not legal conclusions or customer-specific drafting. -->

# 批注与修订执行规则

## 1. 原件安全

- 原协议只读。写入前后都重新计算 SHA-256，任何变化立即失败。
- 输出目录必须与原件分离；输出名称包含“审阅批注与修订版”和原件哈希短码。
- 已存在的输出不得覆盖。所有动作先写入同目录临时派生件，全部验证通过后再发布正式文件。
- 多文件执行中任一动作失败时，不发布尚未发布的正式件；临时文件改名为 `WORKING-DRAFT-FAILED`，执行清单标记 `failed` 并非零退出。

## 2. 身份与时间

- `--author` 必须由本轮用户明确提供；脚本没有默认律师、机构或审阅人。
- 测试可以使用明确带“测试”字样的自动化身份，但不得进入客户正式件。
- 批注和修订时间由 OpenAI Documents 在实际写入时生成，不回填、不错开、不模拟人工耗时。

## 3. 动作执行

- `report_only` 不写回协议。
- `comment` 在已批准目标段落加入原生 Word 批注，批注正文以前缀 `〔finding_id〕` 开始。
- `tracked_edit` 先加入同 finding 批注，再在同一目标段落执行真实 tracked find/replace。
- 写入前必须读取目标段落，确认 `anchor_quote` 存在。修订的 `find_text` 在目标段落必须恰好命中一次。
- 禁止把路径定位失败、零命中或多命中静默降级为成功。需要降级时必须回到 finding 台账重新批准动作。

## 4. 写后验证

每个派生件必须同时通过：

1. OpenAI Documents OpenXML 验证；
2. 批注查询：每个 comment finding 恰有一条带对应 ID 的新增批注，锚点与目标段落一致；
3. 修订查询：每个 tracked finding 恰有一条删除和一条插入，作者、旧文、新文与目标段落一致；
4. 独立 OOXML 清点：原有批注/修订仍在，新增数量与执行清单一致；
5. 原件哈希复核：与 finding 台账、清点文件和写前哈希一致。

正式命令：

```text
node "<SKILL_ROOT>/scripts/apply-approved-findings.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --output-dir "<CUSTOMER_OUTPUT>" --author "本轮用户明确提供的真实身份" --initials "真实缩写" --manifest "<PRIVATE_WORK>/agreement-delivery-manifest.json"
```

执行脚本只消费已批准动作，不判断问题性质，也不自行决定修改文字。
