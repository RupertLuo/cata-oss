# 历史 Skill 模板归档合同

<!-- Boundary: read-only historical Catalyst PPT Skill archive contract. Workbench Core owns product template persistence and task materialization. -->

## 1. 唯一权威

Workbench Core 的 `PptProStore` 是新模板导入、用户可见身份、索引、删除与来源文件持久化的唯一权威。标准新建/修改任务只能接收 Core 按 `templateId + source SHA-256` 选定并物化到线程任务目录的模板文件；Skill 不解析产品级模板 ID，也不访问用户级 Registry 来补齐缺失输入。

Skill 只消费当前任务内的 `ppt-pro-inputs/template/<template-id>.pptx` 及 manifest。模板导入、选择和删除必须经 Renderer → Commands → Local API → Core，不能由 Skill、前端文件操作或脚本旁路完成。

## 2. 历史目录只读

旧版本可能留下以下目录：

- macOS：`~/Library/Application Support/Catalyst/PPT Template Library`
- Windows：`%LOCALAPPDATA%/Catalyst/PPT Template Library`
- Linux：`$XDG_DATA_HOME/catalyst/ppt-template-library`

这些目录是只读历史归档：不得新增 alias/artifact、覆盖 manifest、删除数据或脚本迁移到 Core。为诊断历史数据，`scripts/template/template_registry.py` 只保留 `list`、`resolve`、`verify` 和显式 checkout 读取能力；它不再由 `catalyst_ppt_engine.py` 暴露为产品命令，`store` 永久拒绝。

## 3. 任务内派生产物

模板编译结果只能写在当前线程任务目录，或写入未来由 Core 管理、以 template ID 和 source SHA-256 为身份的派生缓存。本轮不新增全局派生缓存。任务内 `analysis/template-compiled/`、`template_source/`、`templates/` 等产物必须能由 materialized template 和当前编译器重新生成，不能反向注册成产品模板。

## 4. 安全与兼容

1. 不删除、不覆盖、不自动迁移任何历史模板或 alias。
2. 历史归档校验失败只影响该归档读取，不得回退为新写入。
3. 标准产品路径不得读取 `CATALYST_PPT_TEMPLATE_LIBRARY`。
4. selected template 缺失或 source hash 不匹配时停止并回到 Core 选择，不得从历史目录猜测同名模板。
5. 模板门禁、原生 Master/Layout 继承和最终可编辑性要求保持不变。
