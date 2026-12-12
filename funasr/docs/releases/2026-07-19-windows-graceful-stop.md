# FunASR Runtime `v0.1.0-rc.4` Windows 正常停止修复

## 修复范围

- 为 `listen` 增加 `--control-stdin`，通过版本化 JSONL 命令正常停止实时录音。
- 接收 `{"schema":1,"command":"stop"}` 后，继续完成尾段识别、说话人收尾和最终逐字稿写入。
- 保留 Ctrl+C / SIGINT 的交互式停止方式，不改变现有 macOS 使用方式。

## Windows 产物

- `funasr-runtime-windows-x64-0.1.0-rc.4.zip`
- `funasr-release-manifest-windows-x64.json`
- `funasr-release-manifest-windows-x64.sig.json`
- `funasr-runtime-windows-x64-0.1.0-rc.4.zip.sha256`

本次只发布 Windows x64 产物。macOS arm64 继续使用已验证的 `v0.1.0-rc.3`，由 Workbench 的平台级锁分别选择。
