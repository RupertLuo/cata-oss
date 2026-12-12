# Office Canvas Engine：办公三件套首版与 Word 兼容专项设计

- 状态：已确认
- 日期：2026-08-06
- 项目：`office-canvas-engine`
- 上游基线：`genspark-ai/genoffice@c3911b02b687d82bcd034b058f28dfe49f91162d`
- 首发平台：Windows x64、macOS arm64/x64
- 最终宿主：Catalyst

## 1. 决策摘要

首个可交付版本是完整的办公三件套，不再定义为单独的 Word MVP：

- Docs 支持 DOCX 新建、打开、编辑、保存和重新打开；
- Sheets 支持 XLSX 新建、打开、编辑、保存和重新打开；
- Slides 支持 PPTX 新建、打开、编辑、保存和重新打开；
- 三者通过同一个独立 Office Shell 提供文件路由、标签页、最近文档、未保存状态和错误呈现；
- Windows 和 macOS 都必须能够构建、安装并实际启动。

三个编辑器的兼容深度不同。Docs 在首版中额外完成 `CITATION`、固定物理页高和表格分页专项；Sheets、Slides 复用 GenOffice 已有能力，建立基础往返回归，只修复阻止普通文件使用的首版级问题。

本项目不建设新的 C++/Protobuf/Cairo Office 内核，也不复制腾讯私有二进制、协议、代码或前端资源。腾讯 `editor_sdk.exe` 的公开可观察特征只用于约束产品形态：本地运行、离线优先、Web 可视化界面、统一宿主入口和按文档类型分发的编辑能力。实现以 Apache-2.0 的 GenOffice 为维护型上游。

## 2. 产品目标

### 2.1 三件套共同能力

- 在统一 Shell 中新建或打开 `.docx`、`.xlsx`、`.pptx`；
- 根据格式自动路由到正确编辑器；
- 同一 Shell 内可以同时保留不同格式的多个标签；
- 每个标签独立维护标题、文件路径、编辑状态和未保存状态；
- 保存、另存为、关闭后重新打开形成完整闭环；
- 保存失败不能清除未保存状态；
- 一个标签或模块失败不能拖垮其他会话；
- 调试阶段独立运行，不依赖 Cata，也不要求先接入 Catalyst。

### 2.2 格式专项

Docs 的首版专项：

- 将 `CITATION` 字段作为可往返保存的内联字段；
- 封面、提前分页和奇偶空白页保持完整物理纸张高度；
- 表格跨页不在页间空白绘制贯穿边框；
- `w:cantSplit` 和 `w:tblHeader` 生效；
- 修改引用相邻文字后保存，Word 仍能识别原字段。

Sheets 的首版基线：

- 普通工作簿的值、公式、字体、填充、边框、对齐、合并单元格和基础图表可显示；
- 支持基础单元格编辑和现有可保存操作；
- 通过 Rust XLSX sidecar 保存并重新打开；
- 未修改的 ZIP part 继续按现有机制保留压缩字节和 CRC；
- sidecar 缺失、超时、协议不匹配和异常退出能够准确报告。

Slides 的首版基线：

- 文本、图片、基础形状和幻灯片顺序可显示；
- 支持现有文本、元素和页面编辑能力；
- 保存 PPTX 后重新打开；
- 未触碰的 PPTX part 继续保留；
- 渲染或生成失败只影响当前演示文稿会话。

## 3. 非目标

首版不承诺：

- 三种格式完整实现 ECMA-376 或 ISO/IEC 29500 的所有元素；
- Sheets、Slides 达到本轮 Docs 专项同等深度的版式兼容；
- 支持旧 `.doc`/OLE2；
- 直接编辑加密或受密码保护的 Office 文件；
- 在字体缺失、字体版本不同或操作系统不同的情况下逐像素一致；
- 多用户实时协同；
- PDF 和其他预览格式进入三件套发布门槛；
- 首版直接嵌入 Catalyst；
- 分发无明确再分发授权的字体；
- 修改或依赖 GenOffice `ee/` 的非 Apache-2.0 内容。

现有 `.xls`、`.csv` 等导入能力可以保留，但不作为首版三件套验收格式。

## 4. 上游、依赖与许可证策略

`office-canvas-engine` 是 GenOffice 的维护型下游：

- 基线固定为本规范顶部列出的 commit；
- 保留 Apache-2.0 LICENSE、NOTICE 和第三方许可证生成流程；
- `ee/` 不进入仓库下游实现、构建或发布范围；
- 三套编辑器已有内部模型保持不变，不强行统一为新数据模型；
- 通用修复保持小提交，便于审阅和向上游贡献；
- 新增依赖前必须记录许可证、维护状态、Windows/macOS 支持、包体影响和最小 PoC 结论；
- 不重复建设已有、可验证且许可证兼容的能力。

已评估但不作为实时编辑核心：

- `docx-preview`：适合 HTML 预览，但不提供实时重新分页，字段支持不足；
- `Paged.js`：适合打印或从克隆 HTML 生成分页结果，不维护 ProseMirror 的实时选区和事务；
- `Vivliostyle`：核心为 AGPL-3.0，不进入 Catalyst 主程序。

## 5. 总体架构

采用“保留 GenOffice Shell，增加薄的统一模块边界”的路线：

```text
独立 Office Shell
├── 文件路由、标签页、最近文档、dirty 状态、错误中心
├── OfficeModuleRegistry
│   ├── DocsAdapter   → docx-engine + ProseMirror + PageSlice
│   ├── SheetsAdapter → Univer + Rust XLSX sidecar
│   └── SlidesAdapter → pptx-engine + pptx-render
└── Windows / macOS 打包
                │
                └── Catalyst Adapter（后续）
```

不采用以下路线：

- 三个独立应用加自研启动器：生命周期、最近文档和 Catalyst 桥接会重复；
- 把三套编辑器立即重构成一个前端应用：会过早打散已经可用的 GenOffice 边界；
- 让三种格式共享统一编辑数据结构：会丢失格式特有语义并扩大首版风险。

## 6. 统一模块与会话边界

Shell 只能依赖稳定接口，不得读取 Tiptap、Univer 或 PPTX 内部对象：

```ts
export type OfficeKind = 'document' | 'spreadsheet' | 'presentation'

export interface OfficeSession {
  id: string
  kind: OfficeKind
  filePath?: string
  dirty: boolean
  readOnly: boolean
  save(options?: { overwriteExternal?: boolean }): Promise<OfficeResult<OfficeSaveOutcome>>
  saveAs(path?: string): Promise<OfficeResult<OfficeSaveOutcome>>
  close(options: { discardChanges: boolean }): Promise<OfficeResult<void>>
}

export interface OfficeSaveOutcome {
  filePath: string
  targetChanged: boolean
}

export interface OfficeModule {
  canOpen(filePath: string): boolean
  create(): Promise<OfficeResult<OfficeSession>>
  open(filePath: string): Promise<OfficeResult<OfficeSession>>
}

export interface OfficeModuleRegistry {
  resolve(filePath: string): OfficeModule | undefined
  moduleFor(kind: OfficeKind): OfficeModule
}
```

路由规则在首版中是确定的：

- `.docx` → `DocsAdapter`；
- `.xlsx` → `SheetsAdapter`；
- `.pptx` → `SlidesAdapter`；
- 其他扩展名返回 `FILE_UNSUPPORTED`，不能猜测格式后静默打开。

`CatalystAdapter` 后续只实现宿主生命周期、文件权限、窗口嵌入和消息桥接，不修改三套编辑器的内部模型。

关闭 dirty 标签时，Shell 先统一显示“保存 / 放弃 / 取消”：选择保存时先等待 `save()` 成功再调用 `close({ discardChanges: false })`；选择放弃时调用 `close({ discardChanges: true })`；选择取消时不调用 adapter，也不产生错误诊断。

## 7. 打开、保存与恢复数据流

### 7.1 打开

1. Shell 将用户选择的路径交给 `OfficeModuleRegistry`；
2. adapter 在 Electron 主进程验证路径、扩展名、文件存在性和读取权限；
3. adapter 读取包并调用自己的解析器或 sidecar；
4. 必要 part 缺失、加密或结构损坏时终止，不创建可编辑会话；
5. 可安全保留的未知 OOXML 生成 warning，并通过原始 XML/passthrough 保留；
6. 无法保证往返保存但仍能预览的文件只能进入显式只读会话；
7. 解析成功后创建独立会话并交给对应 renderer。

### 7.2 保存

所有 adapter 遵循相同状态机：

```text
dirty
  → serialize
  → write same-directory temporary output
  → module-specific package verification
  → external-change check
  → replace target
  → refresh parser/sidecar session
  → clear dirty
```

只有最后一步完成才能向 Shell 返回 `success`。用户取消另存为返回 `canceled`，不是错误。

模块验证要求：

- Docs：ZIP 可读、必要 part 存在、DOCX parser 能重新打开；
- Sheets：sidecar 校验归档、必要 part 存在、修改 part 与预期集合一致、可建立新 session；
- Slides：ZIP 可读、必要 part 存在、PPTX parser 能重新打开。

如果替换目标之前失败，原文件必须保持不变。如果替换已经完成而 session 刷新失败，错误必须明确标记 `targetChanged: true`，保留 dirty 和恢复副本，并提供重新打开和另存为，不能笼统报告“保存失败”。

检测到外部修改时返回 `SAVE_EXTERNAL_MODIFIED`，由 Shell 提供重新加载、另存为和明确覆盖。只有用户选择覆盖后，Shell 才能调用 `save({ overwriteExternal: true })`。主文件保存禁止退化成未经验证的原地覆盖：现有 Docs `atomicWriteFile` 在 rename 多次失败后直接 `writeFile(target)` 的后备行为不用于三件套正式保存，必须返回对应的结构化失败并保留 dirty 与恢复副本。

### 7.3 恢复

- dirty 会话定期写入 `userData` 下的恢复副本；
- 恢复写入失败产生 `RECOVERY_WRITE_FAILED` warning，编辑仍可继续，但 UI 必须提示当前文档暂时没有恢复保护；
- 正常保存后只删除对应且已确认过期的恢复副本；
- 放弃修改或关闭时撤销该会话的写入授权，防止迟到的异步保存落盘；
- sidecar 或 renderer 崩溃时，其他会话继续运行，受影响会话从磁盘与恢复副本重建。

## 8. 结构化错误协议

当前上游三个模块的错误形态不同：Docs 和 Slides 多数返回字符串；Docs 的外部修改另有 `reason`；Sheets sidecar 虽返回 `code + message`，但客户端会丢弃 code。首版必须在 adapter 边界统一，不允许 Shell 解析错误字符串。

```ts
export type OfficeOperation =
  | 'create'
  | 'open'
  | 'parse'
  | 'render'
  | 'save'
  | 'save-as'
  | 'recover'
  | 'close'

export type OfficeErrorStage =
  | 'route'
  | 'read'
  | 'decode'
  | 'parse'
  | 'render'
  | 'serialize'
  | 'verify'
  | 'write-temp'
  | 'external-check'
  | 'replace-target'
  | 'reload'
  | 'sidecar'

export type OfficeRecoveryAction =
  | 'retry'
  | 'save-as'
  | 'reload'
  | 'overwrite'
  | 'open-readonly'
  | 'restart-module'
  | 'copy-diagnostics'

export type OfficeDiagnosticCode =
  | 'INTERNAL_ERROR'
  | 'IPC_VALIDATION_FAILED'
  | 'FILE_UNSUPPORTED'
  | 'FILE_NOT_FOUND'
  | 'FILE_ACCESS_DENIED'
  | 'FILE_LOCKED'
  | 'DISK_FULL'
  | 'PACKAGE_INVALID'
  | 'PACKAGE_PART_MISSING'
  | 'PACKAGE_ENCRYPTED'
  | 'OOXML_PARSE_FAILED'
  | 'OOXML_UNSUPPORTED_FEATURE'
  | 'SAVE_EXTERNAL_MODIFIED'
  | 'SAVE_SERIALIZE_FAILED'
  | 'SAVE_VERIFY_FAILED'
  | 'SAVE_TEMP_WRITE_FAILED'
  | 'SAVE_REPLACE_FAILED'
  | 'SAVE_RELOAD_FAILED'
  | 'RECOVERY_WRITE_FAILED'
  | 'SESSION_STALE'
  | 'RENDERER_CRASHED'
  | 'SIDECAR_NOT_FOUND'
  | 'SIDECAR_SPAWN_FAILED'
  | 'SIDECAR_VERSION_MISMATCH'
  | 'SIDECAR_TIMEOUT'
  | 'SIDECAR_INVALID_RESPONSE'
  | 'SIDECAR_REQUEST_FAILED'
  | 'SIDECAR_EXITED'

export type OfficeResult<T> =
  | { status: 'success'; value: T; warnings: OfficeDiagnostic[] }
  | { status: 'canceled' }
  | { status: 'failed'; error: OfficeDiagnostic }

export interface OfficeDiagnostic {
  id: string
  code: OfficeDiagnosticCode
  severity: 'warning' | 'error'
  module: 'shell' | 'docs' | 'sheets' | 'slides'
  operation: OfficeOperation
  stage: OfficeErrorStage
  message: string
  technicalDetail?: string
  recoverable: boolean
  actions: OfficeRecoveryAction[]
  targetChanged?: boolean
  context: {
    sessionId?: string
    fileName?: string
    extension?: string
    packagePart?: string
    osCode?: string
    sidecarCode?: string
    sidecarRequestId?: string
    exitCode?: number
    signal?: string
  }
}
```

### 8.1 稳定错误码

公共边界：

- `INTERNAL_ERROR`：仅用于没有命中任何已知映射的异常，必须保留原始异常名称和本地 stack；
- `IPC_VALIDATION_FAILED`：renderer/main 或 main/sidecar 请求未通过 schema，属于程序或版本错误，不能显示成文件损坏。

文件与包：

- `FILE_UNSUPPORTED`：扩展名不受支持；
- `FILE_NOT_FOUND`：文件已移动或删除；
- `FILE_ACCESS_DENIED`：没有读取或写入权限；
- `FILE_LOCKED`：操作系统明确报告资源忙或 sharing/lock violation；
- `DISK_FULL`：临时目录或目标磁盘空间不足；
- `PACKAGE_INVALID`：不是有效 ZIP/OOXML 包；
- `PACKAGE_PART_MISSING`：缺少必要 part，并记录 `packagePart`；
- `PACKAGE_ENCRYPTED`：文件加密或需要密码，不能混报为损坏；
- `OOXML_PARSE_FAILED`：必要 XML 无法解析；
- `OOXML_UNSUPPORTED_FEATURE`：可以继续打开的兼容 warning。

保存与会话：

- `SAVE_EXTERNAL_MODIFIED`：磁盘文件已被其他程序修改；
- `SAVE_SERIALIZE_FAILED`：编辑模型生成 OOXML 失败；
- `SAVE_VERIFY_FAILED`：临时输出未通过格式验证；
- `SAVE_TEMP_WRITE_FAILED`：同目录临时文件写入失败；
- `SAVE_REPLACE_FAILED`：验证通过但无法替换目标；
- `SAVE_RELOAD_FAILED`：目标已经替换，但新会话无法建立；
- `RECOVERY_WRITE_FAILED`：恢复副本写入失败；
- `SESSION_STALE`：请求来自已关闭或失效会话；
- `RENDERER_CRASHED`：当前编辑器 renderer 崩溃或失去响应。

Sheets sidecar：

- `SIDECAR_NOT_FOUND`：二进制没有正确打包；
- `SIDECAR_SPAWN_FAILED`：操作系统拒绝启动；
- `SIDECAR_VERSION_MISMATCH`：协议版本不一致；
- `SIDECAR_TIMEOUT`：普通请求 30 秒、归档请求 180 秒超时；
- `SIDECAR_INVALID_RESPONSE`：JSON 或响应 schema 无效；
- `SIDECAR_REQUEST_FAILED`：sidecar 返回业务错误，保留其 `sidecarCode`；
- `SIDECAR_EXITED`：记录退出码、signal 和最多 8KB stderr。

错误归一化不得依赖本地化后的错误文本，必须结合操作阶段和原始错误码：

- `ENOENT` 在 read/stat 阶段映射为 `FILE_NOT_FOUND`；sidecar 路径不存在映射为 `SIDECAR_NOT_FOUND`；
- `EACCES`/`EPERM` 在 read 或首次 write 阶段映射为 `FILE_ACCESS_DENIED`；
- `EBUSY` 或可取得的 Windows sharing/lock violation 原生码映射为 `FILE_LOCKED`；
- rename 的 `EPERM`/`EACCES` 本身无法区分 ACL、防病毒软件和临时锁定，因此映射为 `SAVE_REPLACE_FAILED` 并保留 `osCode`，不能猜测为 `FILE_LOCKED`；
- `ENOSPC` 映射为 `DISK_FULL`；
- ZIP 打不开映射为 `PACKAGE_INVALID`，ZIP 可读但必要 part 缺失映射为 `PACKAGE_PART_MISSING`；
- `.docx`/`.xlsx`/`.pptx` 出现 Compound File Binary 容器时，只有检测到 `EncryptionInfo` 和 `EncryptedPackage` 流才映射为 `PACKAGE_ENCRYPTED`，否则为 `PACKAGE_INVALID`；
- Electron 对话框的 `canceled` 布尔值是取消操作的唯一依据，不根据空路径或错误字符串猜测；
- sidecar 响应中的业务 `code` 原样保存在 `sidecarCode`，外层稳定码使用 `SIDECAR_REQUEST_FAILED`；
- 只有未命中以上已知条件的异常才使用 `INTERNAL_ERROR`。

### 8.2 UI 与日志

- 标签内显示用户可理解的摘要、错误编号和恢复按钮；
- 详细信息显示模块、操作、阶段、稳定错误码、文件名和时间；
- warning 与 fatal error 分开展示；
- 用户取消任何文件对话框都不产生错误提示；
- 完整诊断写入本地 JSONL，不上传外部服务；
- 日志位于 Electron `userData/logs`，单文件最多 5MB，保留最近 5 个文件；
- UI 默认不显示完整用户目录；复制诊断时将用户目录替换为 `%USER_HOME%`；
- 文档内容、字段正文、单元格值和幻灯片文字不进入错误日志。

## 9. Docs：数据与保存边界

Docs 继续采用三层事实来源：

1. DOCX ZIP/OOXML 原始 part；
2. `docx-engine` 的 Block/Run/TableModel 和 `docxIndex`；
3. ProseMirror 编辑状态。

未触碰 block 使用 `originalXml`，修改的段落或表格只重建对应 XML 单元，未建模内容继续由原始 XML/passthrough 保留。无法安全保存时返回结构化错误或进入只读模式，不能静默丢弃。

### 9.1 单一分页管线

继续使用现有 `PageSlice`、`SectionGeom`、DOM 测量和 ProseMirror 编辑流。编辑画布、分页预览、页码和导出消费同一次分页计算，不新增第二套分页器。

```ts
export interface PageLayoutMetrics {
  contentHeight: number
  usedBodyHeight: number
  remainingBodyHeight: number
}
```

分页 decoration 的视觉高度为：

```text
上一页 remainingBodyHeight
+ 上一页 bottom margin
+ page gap band
+ 下一页 top margin
```

奇偶 section 插入的空白页必须表现为完整白纸和两条页间带，不能因 `PageSlice.start` 相同而被跳过。最后一页补齐到完整 `pageHeight`。

### 9.2 `CITATION`

- 将 `CITATION` 纳入现有 editable inline field allowlist；
- 普通文字继续解析为普通 `Run`；
- 缓存结果成为带 `instrField` 的内联 run；
- 完整 instruction 得到保留；
- 修改字段前后文字不破坏段落样式和 run 格式；
- 重建时生成 begin/instr/separate/result/end；
- 首版不重新计算引用编号，也不提供引用源编辑器。

### 9.3 表格分页

- 逻辑表格保持一个 ProseMirror `docTable`；
- `w:cantSplit` 行整体推到下一页；
- 连续 `w:tblHeader` 行在下一页显示只读镜像；
- 页间装饰遮盖外框、竖线和背景；
- 镜像表头不进入 ProseMirror 文档、不参与保存；
- 分页重测排除 decoration，保证幂等。

如果 Chromium collapsed-border 无法稳定遮盖，只允许修改 table NodeView 的绘制层；表格 schema、CellSelection 和事务继续保持唯一。

## 10. Sheets 与 Slides 的首版保护边界

### 10.1 Sheets

- renderer 只持有 sidecar session ID 和已验证、受大小限制的数据；
- IPC 请求继续经过 Zod schema；
- sidecar 的 `code`、request ID、退出信息不能在 adapter 中丢失；
- 保存前检查源文件 SHA-256，外部变化映射为 `SAVE_EXTERNAL_MODIFIED`；
- 保存后的新 session 成功建立之前不能清除 dirty；
- sidecar 重启会使旧 session 失效，必须从磁盘与恢复 journal 重建，不能继续使用陈旧 ID；
- 只读或不支持保存的操作在 UI 中预先禁用，不允许编辑后才告知无法保存。

### 10.2 Slides

- 每个 renderer 只操作自己的 deck session；
- 保存成功后才调用现有 `commitSaved` 清除 element/meta dirty；
- 保存输出必须经过 PPTX 必要 part 和 parser 重开验证；
- Save As 取消返回 `canceled`；
- renderer 崩溃后从磁盘与恢复副本重建当前 deck，其他会话继续运行；
- 不支持往返的元素保持原始 part 或只读，不能静默删除。

## 11. 真实文档与测试资料

用户提供的《中美光芯片行业深度报告.docx》只作为本地私有回归：

- Microsoft Word 当前参考输出为 105 页；
- 包含 122 个 `CITATION` 字段、28 张表格和 248 个字段；
- 第 1 页验证封面和固定纸张；
- 第 3 页验证引用段落；
- 第 9、10 页验证 `cantSplit`、重复表头和跨页边框；
- 原文件、抽取 XML、Word PDF 和截图不进入 Git。

公开仓库只提交从零构造的最小 DOCX/XLSX/PPTX fixture。私有资料统一放在 `.local-compat/`。

## 12. 测试策略

### 12.1 统一模块测试

- 三种扩展名准确路由；
- create/open/save/saveAs/close 的状态一致；
- `success`、`canceled`、`failed`、warning 不混淆；
- 保存失败、外部修改或验证失败保留 dirty；
- 一个模块失败不影响另外两个模块；
- 诊断信息不包含文档内容和未经脱敏的用户目录。

### 12.2 格式回归

Docs：

- `CITATION` 解析、段落/run 格式与 OOXML 往返；
- 单栏、多栏、重复表头和空白页的页面高度；
- 强制分页、`cantSplit`、重复表头和表格边框；
- 选择、输入、撤销、重做不受分页 decoration 影响。

Sheets：

- 值、公式、样式、合并单元格、基础图表；
- 编辑后保存并重新打开；
- 未修改 ZIP part 的 CRC 不变；
- 外部文件改变、sidecar 超时、非法响应和异常退出。

Slides：

- 文本、图片、基础形状、页面增删和顺序；
- 编辑后保存并重新打开；
- 未修改 part 保留；
- parser、保存验证和 renderer 崩溃恢复。

### 12.3 Shell 端到端测试

- 同时打开 DOCX、XLSX、PPTX 并切换；
- 每个标签独立显示文件名、类型和 dirty；
- 关闭 dirty 标签时保存、放弃、取消行为正确；
- 权限不足、外部修改、临时写入失败、sidecar 超时和 renderer 崩溃显示准确代码；
- 应用重启后最近文档和恢复会话行为正确。

### 12.4 平台与视觉测试

- Windows x64：完整测试、`build:all`、安装包和实机启动；
- macOS arm64/x64：完整测试、分发构建和实机启动；
- Windows/macOS 分开保存截图与字体替代记录；
- 字体可匹配时严格比较页数、页首和页尾；
- 字体缺失时记录替代字体，不声称跨平台页数完全一致。

## 13. 首版发布门槛

必须同时满足：

1. 一个统一 Office Shell 中 Docs、Sheets、Slides 都能新建、打开、编辑、保存并重新打开；
2. 三种格式可以同时位于不同标签，dirty 和关闭行为彼此独立；
3. Docs 的 `CITATION`、固定页高、奇偶空白页和表格分页专项通过；
4. Sheets 的基础 XLSX 往返和 sidecar 错误测试通过；
5. Slides 的基础 PPTX 往返和 renderer 隔离测试通过；
6. 保存经过临时输出、格式验证、目标替换和 session 刷新，不误报成功；
7. 错误能够准确指出模块、操作、阶段、稳定错误码和恢复方式；
8. 当前 GenOffice 测试、类型检查、新增测试和许可证检查通过；
9. Windows x64、macOS arm64/x64 均能构建并启动；
10. 私有文档和专有字体不进入 Git；
11. 不依赖 Cata、腾讯私有组件、私有资源或 GenOffice `ee/`。

## 14. 后续项目

首版完成后再分别设计：

1. Catalyst adapter；
2. PDF 与其他预览格式路由；
3. Sheets、Slides 的下一轮深度兼容；
4. `.doc`/OLE2 的依赖、安全和许可证评估；
5. 评论、修订、复杂字段和更多 Office 高级功能。

## 15. 规范来源

- GenOffice：<https://github.com/genspark-ai/genoffice>
- ECMA-376：<https://ecma-international.org/publications-and-standards/standards/ecma-376/>
- ProseMirror：<https://prosemirror.net/>
- Paged.js：<https://github.com/pagedjs/pagedjs>
- docx-preview：<https://github.com/VolodymyrBaydalka/docxjs>
- Vivliostyle：<https://github.com/vivliostyle/vivliostyle.js>
- OOXML `CITATION` 以 Microsoft Word 生成的字段结构和缓存结果作为兼容基准。
