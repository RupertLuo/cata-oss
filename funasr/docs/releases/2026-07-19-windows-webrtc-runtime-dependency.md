# FunASR Runtime `v0.1.0-rc.6` Windows WebRTC 运行依赖修复

## 修复范围

- 继承 `v0.1.0-rc.5` 的 Windows 线上/线下实时会议对齐、WASAPI 双轨采集、WebRTC AEC3、50 ms 批量推送和完成状态修复。
- Windows 便携包新增 `abseil_dll.dll`，满足 `catalyst-funasr.exe` 直接 PE 依赖。
- Windows 发布契约将 `bin/abseil_dll.dll` 设为必需文件，后续遗漏会在生成或验证 manifest 时失败。

## 验证要求

- 解包后使用只包含包内目录和 Windows System32 的 PATH 启动 `catalyst-funasr.exe`。
- 执行模型校验、设备枚举、文件转写和实时转写 smoke。
- Workbench vendor 与 `win-unpacked` 必须锁定 rc.6 manifest 内容 ID。

## 发布范围

- 发布 Windows x64 ZIP、canonical manifest、Ed25519 签名和 SHA-256 文件。
- `v0.1.0-rc.5` 保留审计记录但标记为撤回，不再由 Workbench lock 消费。
- macOS arm64 继续使用已验证的 `v0.1.0-rc.3`。
