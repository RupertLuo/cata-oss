# Mobile API v1：客户端与本地联调契约

状态：由 Swift 客户端和 loopback fixture 实现，生产服务待建。Base path：`/mobile/v1`。
本文件只拥有新增移动端契约，不重定义现有 Desktop Local API、Runtime 或产品账号权威。

## 边界

```text
iPhone SwiftUI -> Mobile API (HTTPS + product session)
                         -> future cloud account / storage / Runtime service

local development only:
iPhone simulator or macOS SwiftUI preview -> loopback contract fixture
```

服务端必须从已验证的产品会话取得账号与资源 owner。路径、projectId、fileIds、请求正文中的任何客户端字段
都不具有授权效力。正式服务不能把所有手机账号转发到同一个桌面 Local Backend 实例，不能向手机签发桌面能力，
也不能将桌面 Local API 监听地址开放到公网。具体桌面契约仍见 `docs/400-contracts/400-system-boundaries.md`。

当前仓库的 Product Account 和桌面数据均由各自已有 owner 管理。真正实现跨端时，需要独立的云端数据所有权、
Runtime 执行环境与同步协议；同名接口或相同账号邮箱不代表数据已经同步。

## 传输

- 生产 HTTPS origin；原生客户端拒绝 HTTP、URL 内嵌凭据、query、fragment 和自定义 base path。
- 只有显式启用的 Debug/联调入口允许 localhost/127.0.0.1/::1 HTTP。
- 认证：`Authorization: Bearer <product-access-token>`。客户端使用无 Cookie、无持久 HTTP cache 的 URLSession。
- 原生客户端禁止 HTTP 重定向，避免将会话或登录正文转交到其他目标。
- JSON 字段使用 camelCase；时间为无小数秒的 UTC ISO 8601 字符串。
- 通用错误：`{"code":"stable_code","message":"用户可读说明"}`，HTTP 401 使当前会话失效。
- JSON 读取最多 4 MiB，错误最多 16 KiB，文件最多 20 MiB；下载逐字节有界接收。
- fixture 只用于原生客户端，拒绝含 Origin 的浏览器请求，不提供 CORS 代理。

## 路由

| Method | Path（省略 `/mobile/v1`） | 输入 | 返回 |
| --- | --- | --- | --- |
| POST | `/auth/login` | `{email,password}` | `Session` |
| POST | `/auth/logout` | 空 | 2xx；撤销当前 token |
| GET | `/account` | 无 | `Account` |
| GET | `/threads?cursor=...` | opaque cursor | `Page<Conversation>` |
| POST | `/threads` | `{projectId?:string}` | `Conversation` |
| GET | `/threads/:id` | 无 | `Conversation` |
| POST | `/threads/:id/turns` | `{text,fileIds:string[]}` | 202 `Conversation` |
| POST | `/threads/:id/turns/:turnId/interrupt` | 空 | `Conversation` |
| GET | `/projects` | 无 | `Page<Project>`；本版 `nextCursor:null` |
| GET | `/files` | 无 | `Page<MobileFile>`；本版 `nextCursor:null` |
| POST | `/files` | binary body, Content-Type, X-Cata-Filename | `MobileFile` |
| GET | `/files/:id/content` | 无 | 鉴权后的文件字节 |

除 login/logout 外，所有 POST 必须携带 `Idempotency-Key`。服务在当前账号内绑定
`key + path + content type + filename + body fingerprint`，相同 intent 返回原 receipt，不同 intent 返回 409。
fixture receipt 只在内存存在；正式服务必须持久化 receipt，不能把“连接成功”或“已经返回 202”当作执行完成。

## 数据结构

精确的 Swift Codable 类型在 `Sources/CataMobileCore/Models.swift`，生产方为 `dev/server.mjs`。

- `Session`: account、accessToken、expiresAt。Keychain 绑定服务 origin；恢复时重新校验 account.id。
- `Account`: id、name、email。会话和 owner 由服务确定。
- `Conversation`: id、revision、title、projectId、updatedAt、messages、turn。
- `Message`: id、role (`user` / `assistant`)、text、files。
- `ActiveTurn`: id、state (`queued` / `inProgress` / `completed` / `interrupted` / `failed`)、detail。
- `MobileFile`: opaque id、name、mediaType、byteCount、createdAt；没有桌面路径或任意远程下载 URL。
- `Project`: id、name、detail。
- `Page<T>`: data、nextCursor。线程列表本地联调每页 20 条，后续使用 cursor 获取。

每次任务状态或内容发生变化，服务增加 conversation.revision。客户端只接受相同或更高 revision，防止迟到列表、
重放 receipt 覆盖已接受的新状态。正式服务应在相同 revision 下返回完全相同的投影。
未知 turn state 必须导致解码失败，不能显示“完成”。

本版通过前台轮询读取增量内容：运行中约 1 秒，闲置约 8 秒，连接错误约 5 秒；进入后台停止轮询。
返回前台重新读取权威状态。没有 APNs，也不宣称 iOS 在后台持续执行模型任务。
“停止”显示后端返回的状态，不在点击按钮时乐观显示已停止。

文件最多 20 MiB、每条消息最多 8 个；用户通过 PhotosPicker/Files 选择后才上传。
X-Cata-Filename 是百分号编码的文件名，服务验证并生成 opaque id。客户端预览只下载鉴权字节，
在独立临时目录中使用安全 basename；iOS 临时文件开启完整文件保护，关闭预览或退出账号清理。
用户主动通过系统分享存到其他应用的文件由用户与目标应用管理。

## 从本地联调走向正式服务

1. 提供已部署的 HTTPS origin，接入真实 Product Account Session，并保留资源级 owner 校验。
2. 云端持久化账号隔离的项目、文件、对话、revision 和 mutation receipt。
3. 每个账号/任务采用隔离的 Runtime 执行与资源授权；服务端执行真正的 Agent 工作。
4. 设计桌面与云端同步和冲突恢复；电脑本地资料只在明确选择后发布。
5. 将项目/文件分页、文件上传事务、会话刷新、增量事件/通知与大历史裁剪作为版本化能力补齐。
6. 用实际 iPhone、正式测试账号和真实文件进行完整验收。

fixture 的固定测试密码、内存数据库、定时模拟回复和 loopback HTTP 均不具备生产资格，不得直接部署上线。
