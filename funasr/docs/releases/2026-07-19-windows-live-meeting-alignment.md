# FunASR Runtime `v0.1.0-rc.5` Windows 实时会议对齐

> **已撤回：** Windows 便携包遗漏 WebRTC 的动态依赖 `abseil_dll.dll`，解包后无法启动。请使用补齐依赖并通过便携包启动验证的 `v0.1.0-rc.6`。

## 修复范围

- Windows 线下会议改为完整消费 WASAPI 麦克风积压包，避免实时录音期间丢失音频。
- Windows 线上会议新增 WASAPI 系统回环双轨采集，并与 macOS 共用 `ConferenceCapture`、Nano sidecar 和终稿流程。
- Windows 接入 WebRTC AEC3，保持麦克风原轨、系统原轨和回声消除处理路径与 macOS 一致。
- 修正原生后端实时终稿事件类型，录音未停止时即可向客户端逐句发送逐字稿。
- 会议音频按配置的 50 ms 批次持久化和推送，避免 Windows 每 10 ms 双轨刷盘造成处理速度低于实时速度。
- 已完成的会议不再被析构清理错误地降级为 `aborted`。

## Windows 验证

- 14 秒线上双轨实测生成 13.63 秒有效音频，麦克风与系统 WAV 长度一致，进程退出码为 0。
- 第一个实时终稿事件在录制第 6.02 秒出现，早于停止录制。
- 停止后 sidecar ACK 与捕获末尾一致，会话最终状态为 `completed`。

## 发布范围

- 发布 `funasr-runtime-windows-x64-0.1.0-rc.5.zip` 及其清单、签名和 SHA-256 文件。
- macOS arm64 继续使用已验证的 `v0.1.0-rc.3`；本次业务流程改动使用共用代码，原生采集适配器仍按平台分别实现。
