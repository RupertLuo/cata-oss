# 安装到 iPhone

目标产物是实际 iOS App。模拟器 `.app`、无签名的 `.ipa`、macOS 的临时 ad-hoc 签名都不能直接装到普通 iPhone。
本地联调版明确显示示例数据和模拟回复；正式模型服务仍需后续接入。

## 1. 开发工具

安装完整 Xcode 和 iOS 平台组件。以 Apple 的 [系统要求](https://developer.apple.com/xcode/system-requirements) 为准。
本机 macOS 26.5.1 可使用 Xcode 26.6；2026-09-15 的 App Store Xcode 27 要求 macOS 26.6，实际获取时被拒绝。
兼容版本可从 [Apple Developer 下载](https://developer.apple.com/download/all/?q=Xcode%2026.6)，需要在网站登录 Apple ID。

脚本优先使用 `/Applications/Xcode.app`，也支持 `DEVELOPER_DIR` 指向其他正式 Xcode 安装，不修改全局工具选择。

```sh
bash dev/iphone.sh doctor
```

## 2. 手机连接本地服务

手机和 Mac 连接同一可信 Wi-Fi。在 `apps/ios` 运行，地址替换成 Mac 的 Wi-Fi 地址：

```sh
CATA_MOBILE_LAN_IP=192.168.1.13 node dev/phone-server.mjs
```

服务只绑定指定私网地址，拒绝公网、通配和未分配到本机的地址。
它生成 30 天有效的本地测试证书和随机联调密码；证书、私钥、地址配置都被 Git 忽略。
密码会在启动终端显示，每次重启刷新，登录账号为 `demo@cata.test`。

生成的 `Config/Phone.local.xcconfig` 仅被 Debug 引用。**先启动服务，再构建 App**。
App 仅信任构建时包含的这张测试证书，并继续检查证书有效期、签名和 TLS 地址匹配。
不需要在手机安装系统根证书，也不需要关闭证书校验。Release 不启用该信任入口。
首次打开 App 时允许「本地网络」权限；电脑防火墙也需允许此 Node 监听。

Mac IP 改变或证书过期时，先停止联调服务，再备份/移走 `.local-fixture` 后重新运行并重新构建 App。
联调进程用 `active.lock` 防止并发覆盖；如果进程意外退出，确认没有服务运行后再移走该锁文件。
关闭服务即停止网络访问；此内存服务不连接桌面 Local API、Runtime 或正式账号。

## 3. 个人 iPhone 安装（普通 Apple ID）

1. Xcode → Settings → Accounts 登录 Apple ID。
2. USB 连接并解锁 iPhone，在手机确认「信任此电脑」，按 Xcode 提示启用开发者模式。
3. 打开 `Cata.xcodeproj`，Signing & Capabilities 选择 Personal Team。
4. 如果默认 bundle ID 不可用，换成属于自己的唯一标识；选择连接的 iPhone，点击 Run。

也可以在配置好 Xcode 账号后使用脚本：

```sh
CATA_APPLE_TEAM_ID=YOURTEAMID \
CATA_IPHONE_ID=YOUR_DEVICE_IDENTIFIER \
CATA_MOBILE_SERVICE_URL=https://MAC_WIFI_IP:8788 \
CATA_BUNDLE_ID=your.unique.cata \
bash dev/iphone.sh install
```

Team ID 来自 Xcode，设备 UDID 使用 `doctor` 的 Xcode destinations 列表中的 `id`；不要原样使用占位符。
脚本构建真机架构，检查签名及描述文件，再使用 `devicectl` 安装和启动。
普通 Apple ID 的个人描述文件通常 7 天到期，需要重新构建安装。见 [Apple 账号说明](https://developer.apple.com/help/account/basics/about-your-developer-account)。

## 4. Ad Hoc 测试包（付费开发者团队）

Ad Hoc 仍需要 Apple Distribution 证书和包含测试手机的描述文件。
团队需要注册该 iPhone，然后让 Xcode 管理签名。见 [Apple Ad Hoc 要求](https://developer.apple.com/help/account/provisioning-profiles/create-an-ad-hoc-provisioning-profile)。

```sh
CATA_APPLE_TEAM_ID=YOURTEAMID \
CATA_MOBILE_SERVICE_URL=https://MAC_WIFI_IP:8788 \
CATA_BUILD_CONFIGURATION=Debug \
bash dev/iphone.sh adhoc
```

本地证书联调明确选择 Debug；正式 HTTPS 服务使用默认 Release。
脚本使用 registered-device `release-testing` 导出方式；成功后产物为 `DerivedData/iPhone/AdHoc/Cata.ipa`。
通过 Xcode / Apple Configurator 安装到描述文件所包含的 iPhone。脚本不会上传 App Store Connect。

## 当前验证状态

打包脚本通过 Bash 语法检查，缺少完整 Xcode 时会明确失败。
共享 SwiftUI/Core 编译、24 项客户端断言、6 组服务测试、真实 Swift 回环 HTTPS 和不跟随重定向检查通过。
私网 HTTPS 检查发生 TLS 连接超时；回环 HTTPS 的通过不能证明当前 Mac 与 iPhone 之间的网络可用。
实际 iOS 编译、签名、Ad Hoc 导出和 iPhone 安装尚未完成；不能将这些脚本本身视为可安装版本。
