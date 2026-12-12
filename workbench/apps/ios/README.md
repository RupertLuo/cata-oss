# Cata for iPhone

原生 SwiftUI 客户端，最低 iOS 17。按用户确认的范围，本轮交付**客户端和本地接口联调**。
这是可以继续开发的 iOS 工程；尚未打包 IPA、连接正式云端或验证 iPhone 真机。
用户后续要求交付可安装测试版，已增加真机/Ad Hoc 构建安装脚本与私网 HTTPS 联调入口，操作见 [iPhone 安装](docs/iphone-install.md)。
当前还缺完整 Xcode 和 Apple 签名，不能将源代码或安装脚本视为已交付安装包。

## 产品方式

手机默认面向独立登录、继续对话、项目上下文和文件交付。桌面与手机最终通过同一产品账号和云端数据工作；
手机无需保持桌面应用在线。云端同步与执行尚未实现，当前本地测试服务明确标注模拟回复。

参考 [ChatGPT 项目与聊天](https://learn.chatgpt.com/zh-Hans/docs/projects?surface=app) 的产品组织方式：
相关对话与材料归入项目；本机文件需主动上传。这里是 Cata 的产品设计选择，不是对 ChatGPT 内部架构的推断。

| 手机端入口 | 当前实现 |
| --- | --- |
| 对话 | 新建、继续历史、搜索已加载历史、分页、项目内对话、增量状态读取、停止任务 |
| 输入 | 多行文字、系统照片选择、Files 文件选择、最多 8 个附件、单文件 20 MiB |
| 项目 | 项目列表、详情、相关对话、携带项目身份开启对话 |
| 文件 | 列表、搜索、鉴权下载、系统 Quick Look 预览、系统分享/存储 |
| 账号 | 登录、Keychain 保存会话、恢复校验、退出注销与本机状态清理 |
| 恢复 | 未确认发送保留草稿并复用幂等键、旧响应不能覆盖新 revision、账号切换丢弃迟到数据 |
| 外观 | 沿用 Cata 品牌、系统深浅色、可访问性标签、可伸缩文本与触控布局 |

聊天草稿目前只保留在进程内，退出账号或关闭应用会清除。没有自动离线发送队列。
目前项目/文件接口返回完整的有界列表；未来服务提供分页时，需先扩展对应客户端入口。
没有自定义语音/拍照按钮；可使用 iOS 系统键盘听写，照片通过系统 PhotosPicker 选择。

## 启动本地联调

不需要第三方 Swift 依赖。Node.js 用于仅监听 `127.0.0.1` 的测试服务。

从 `apps/ios` 执行：

```sh
node dev/server.mjs
```

测试账号：`demo@cata.test` / `cata-preview`。第二个隔离账号：`second@cata.test` / `cata-preview`。
这些凭据只属于内存测试服务，与 Cata 正式账号无关。重启测试服务后清空测试数据和会话。

### 有完整 Xcode：运行 iPhone 模拟器

1. 打开 `Cata.xcodeproj`，选择 `Cata` scheme 和一个 iPhone 模拟器。
2. Debug 配置连接 `http://127.0.0.1:8787`；先启动上面的本机服务，再运行 App。
3. 用测试账号登录，创建对话、上传文件、发消息、查看模拟回复和分享附件。

签名真机时，在 Xcode 中选择自己的 Development Team；模拟器通常不需要配置 Team。
真机上的 `127.0.0.1` 指向手机本身，不能直接连接 Mac。
真机使用显式启动的 `dev/phone-server.mjs` 私网 HTTPS 入口，详见 [iPhone 安装](docs/iphone-install.md)。
默认服务仍只监听回环；不要将任一内存测试服务公开到互联网。

### 只有 Command Line Tools：运行共享 SwiftUI 开发预览

```sh
sh dev/swift.sh build
sh dev/swift.sh run cata-mobile-preview
```

该预览在 macOS 上运行同一套 SwiftUI 业务视图和网络客户端，不是 iOS 模拟器。
macOS 的工具栏、TabView、系统文件选择与分享控件和 iPhone 不同。
可显式设置 `CATA_MOBILE_AUTOLOGIN=1` 省略测试登录。
`CATA_MOBILE_SNAPSHOT=/absolute/path.png` 可导出该预览窗口自身的内容，便于布局检查。
这些开关只存在于开发预览可执行文件，不进入 iPhone App。

预览的「布局检查」菜单支持小屏/标准屏/大屏、深浅色和字体环境切换；
布局取舍与 iPhone 验收边界见 [UI / UX 说明](docs/ui-ux.md)。

### 检查命令

```sh
# 编译核心、SwiftUI 界面、开发预览和测试运行器
sh dev/swift.sh build
# 不依赖 XCTest，适用于仅安装 Command Line Tools 的 Mac
sh dev/swift.sh run cata-mobile-tests
# 服务边界测试，各用例只监听临时本机端口
node --test dev/server.test.mjs
# 编译之后，用回环 HTTPS 验证显式测试证书信任和真实 Swift 接口流程
node --test dev/tls.test.mjs
# 先启动测试服务；用真实 Swift URLSession 走完整 HTTP 链路
sh dev/swift.sh run cata-mobile-check
```

`dev/swift.sh` 将编译缓存保留在 `.build/`。它禁用 SwiftPM 自己的嵌套构建 sandbox，以兼容受限的
开发宿主；不改变 iOS 应用的沙箱、权限或网络策略。仓库的 Node/Rust/桌面依赖和桌面启动路径不变。

## 后续云端接入

接口定义见 [Mobile API](docs/mobile-api.md)。这是新增的移动端服务契约，由当前客户端和测试服务共同实现，
**不是现有桌面 Local API，也不是已部署的正式云端服务**。

Release 服务地址默认留空，登录不可用且明确提示内测准备中，不会偷偷回退到测试数据。
准备好正式服务后，通过不进入 Git 的 `Local.xcconfig` 或发布配置提供 HTTPS origin：

```xcconfig
CATA_SERVICE_URL = https:/$()/your-cata-service.example
```

完整 HTTPS 地址不能直接写成带 `//` 的 xcconfig 值，`/$()/` 用于避免被解释为注释。
客户端不会保存模型 API key，不会接收 Desktop Local Capability，不会连接桌面本地端口或上传整个电脑目录。

上线前仍需完成：正式账号适配、云端 Runtime 执行与存储、桌面同步、项目/文件规模化分页、
iOS 模拟器和真机验收、Apple 签名和发布资料。推送通知、原生语音、自定义相机、Office 深度编辑属于后续能力。

## 验证边界

本轮在 macOS Command Line Tools 上验证 Swift 编译、客户端状态恢复与隔离测试、Node 服务边界测试、
真实 URLSession HTTP 登录/发消息/停止/附件往返。共享 SwiftUI 预览仅用于桌面宿主上的视觉检查。
由于此机器没有完整 Xcode、iPhone SDK 或模拟器，没有运行 `xcodebuild`、iPhone UI 测试、真机安装或 TestFlight。
2026-09-15 已安装 App Store CLI 并尝试官方 Xcode 下载：App Store 因 macOS 版本不满足 Xcode 27 要求而拒绝，
兼容的 Xcode 26.6 官网下载需要用户登录 Apple ID。私网 HTTPS 检查在此机器上遇到 TLS 连接超时，尚未证明真机网络可用。
不能把本地模拟任务完成解释为正式 Cata Agent 或 Office 处理成功。
