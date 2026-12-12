# FunASR Runtime 发版手册

一次发版要产出**两个平台**的包，让 Windows 侧的 manifest 被**受保护 CI 签名**，最后更新 Workbench
的 `runtime/funasr-release.lock.json`。整条链跨三台机器、两个仓库，中间每一环都有过踩坑记录——
先读完 §5「环境陷阱」再动手，能省掉大半天。

## 1. 前置

| 需要 | 位置 | 说明 |
|---|---|---|
| Windows 构建机 | 本机 | 需 `out/`（vcpkg 构建树）与 `models/`；**必须用 pwsh 7** |
| macOS 构建机 | `catalyst-macos-worker`（Mac mini, arm64） | `build-package-macos.sh` 用 `uname -m` 拒绝跨架构，**不能在 Windows 上交叉构建** |
| 签名 runner | 本机 `actions-runner/funasr-signing/` | 必须注册在**本仓库**名下，标签 `[self-hosted, Windows, X64, catalyst-signing]` |
| 签名私钥 | 本仓库 GitHub secret `CATALYST_SKILL_SIGNING_PRIVATE_KEY` | Ed25519 PEM，**禁止落盘** |
| Apple 签名证书 | macOS 构建机 keychain | `Developer ID Application` 证书及私钥；`.p12` **禁止提交** |

## 2. 构建两个平台

版本号用 SemVer 预发布式（`0.1.0-rc.N`），两平台必须**同号**。

先 dispatch macOS 正式构建，记录该 run 的完整 `headSha`；成功后由 workflow 创建新
Release 和 tag，不要预先创建同名 tag。Windows 正式构建通过 `source_revision` 固定到该
40 位提交，并校验现有 Release/tag 后直接上传资产，避免依赖 Actions artifact 配额。
Windows 的 `dependency_source` 指向已有 pinned `.deps` 和 vcpkg 安装树；源码和应用
输出在 runner checkout 中隔离，依赖 junction 在结束时移除。Python 使用固定版本、
SHA-256 校验的官方便携包，放在本次 run 的临时目录中。两平台均运行 native speaker
短片段、推理失败及 speaker window 回归；Windows 使用仓库内 ONNX fixture，macOS
同时使用固定的真实 CAM++ 权重。四个资产上传后继续 §3 的 Windows manifest 签名。
非正式 Windows 构建仍可上传 Actions artifact。

```bash
gh workflow run package-macos.yml --ref main -f package_version=0.1.0-rc.N -f formal_release=true
# macOS 发布成功后，使用其完整 headSha：
gh workflow run package-windows.yml --ref main -f package_version=0.1.0-rc.N \
  -f source_revision=<macOS-run-headSha> -f formal_release=true
```

```powershell
# Windows —— 注意是 pwsh，不是 powershell 5.1
pwsh -NoProfile -File scripts/build-package.ps1 -Platform windows-x64 -Version 0.1.0-rc.N
python scripts/funasr_release.py verify `
  --archive dist/funasr-runtime-windows-x64-0.1.0-rc.N.zip `
  --manifest dist/funasr-release-manifest-windows-x64.json
```

```bash
# macOS 正式资产——在 Mac 上执行；Developer ID 签名发生在 manifest 哈希之前
export APPLE_SIGNING_IDENTITY='Developer ID Application: Shanghai Ruijianzi YuanTechnology Co., Ltd (7N3UL8HT6W)'
export APPLE_TEAM_ID='7N3UL8HT6W'
bash scripts/build-package-macos.sh --version 0.1.0-rc.N
python3 scripts/funasr_release.py verify \
  --archive artifacts/funasr-runtime-darwin-arm64-0.1.0-rc.N.tar.gz \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

Windows 产物落在 `dist/`，macOS 落在 `artifacts/`。两边的 manifest 里 `source_revision` 必须一致
且等于本次发版的 commit。

本地只做布局或功能验证时必须显式添加 `--allow-unsigned-internal`，它会生成 ad-hoc 签名产物，
不得上传 Release，也不能被 Workbench 正式打包接受。正式脚本会为包内每个 Mach-O 使用
Developer ID Application、hardened runtime 和 Apple 安全时间戳签名，然后才创建归档与 manifest；
此后重新签名会改变文件哈希并使 manifest 失效。原始 Mach-O 不能单独 staple，最终公证票据由
Workbench `.app` 与 `.dmg` 提交并装订。

把 macOS 产物取回 Windows 机器后**先比对 sha256 再上传**——867MB 走 SSH，中途损坏会一路带进 lock，
等桌面端下载时才炸，那时排查成本高得多。

## 3. 发布与签名

```powershell
gh release create v0.1.0-rc.N --prerelease --title "FunASR Runtime 0.1.0-rc.N" --notes "..."
# 逐个上传，不要一条命令传多个：某个失败不会连累其他，也便于定位
gh release upload v0.1.0-rc.N <asset> --clobber
```

四个资产传完后触发签名。**只签 windows**——消费侧 `scripts/funasr-release.mjs` 里
`if (platform === "windows-x64")` 那行决定了 darwin 分支根本不验签，所以 lock 里 darwin 没有
`signature` 字段是设计如此，不是遗漏：

```powershell
gh workflow run sign-release-manifest.yml `
  -f release_tag=v0.1.0-rc.N `
  -f manifest_asset=funasr-release-manifest-windows-x64.json `
  -f signature_asset=funasr-release-manifest-windows-x64.sig.json `
  -f key_id=<当前 key ID>
```

签名保护的是 **manifest 本身**，而 manifest 里逐条列着包内每个文件的 sha256。链条是「签名认
manifest → manifest 认每个文件」。它防的不是传输损坏（那有 sha256 就够），而是**有人能改 Release
资产**：重传一个恶意归档加配套 manifest，光比 sha256 是对得上的，因为两个都被换了。这批东西会解包
成本机可执行文件运行，所以这道闸是实的。

## 4. 更新 Workbench 依赖

`catalyst-workbench-private/runtime/funasr-release.lock.json` 每个平台要更新 `releaseTag`、
`version`、`sourceCommit`/`sourceRevision`，以及三类资产（archive / manifest / signature）的
`url`、`name`、`length`、`sha256`。`url` 是 `api.github.com/.../releases/assets/<id>` 形式，
asset id 得从 release API 现取：

```powershell
gh api repos/RupertLuo/catalyst-funasr-runtime-private/releases/tags/v0.1.0-rc.N `
  --jq '.assets[]|"\(.id)\t\(.name)\t\(.size)"'
```

校验：

```powershell
node scripts/development-locks.mjs
node --test scripts/tests/funasr-release.test.mjs
# 还应顺带跑：verify-desktop-release-inputs / electron-vendor-state /
#            verify-packaged-catalyst / windows-release-workflow
```

最可靠的一步是拿**消费侧真实代码**验一遍，而不是只信测试：`validateFunAsrManifest()` 会一次做完
验签、资产身份比对和 canonical manifest 校验。

## 5. 环境陷阱

这些都是实际卡住过的，按出现频率排：

**签名 runner 必须注册在本仓库。** 注册在 `catalyst-workbench-private` 上的 runner 对本仓库
**不可见**，而 GitHub 个人账号又没有组织级 runner 可共享。表现是 workflow 一直 `queued` 无人认领，
很容易误判成"机器没开"。查证：

```powershell
gh api repos/RupertLuo/catalyst-funasr-runtime-private/actions/runners `
  --jq '.runners[]|"\(.name) \(.status) [\([.labels[].name]|join(","))]"'
```

**runner 必须从无代理 shell 启动。** 它会把父进程的 `HTTP_PROXY`/`HTTPS_PROXY` 继承给每个 job，
job 里的 `git` 随之走代理并 TLS 失败。光在 runner 目录写 `.env` 设 `NO_PROXY` **不够**——那只是叠加，
不会清掉已继承的变量。正确做法是启动前就把代理变量清空，`.env` 作为第二道保险：

```
NO_PROXY=github.com,api.github.com,.githubusercontent.com,.actions.githubusercontent.com
```

**大资产上传要去代理。** 带代理时连 7KB 的 manifest 都会 `TLS handshake timeout`；去掉代理后
852MB 一次过。

**checkout 连不上时可以走本地仓库。** 本机到 `github.com:443` 曾出现**系统性**不通——仓库只有
362 KiB、`git ls-remote` 秒回，但 `git fetch` 每次 21 秒后连接失败。本地已有完整 clone 时可以临时
把 URL 映射过去，用完立即撤销：

```powershell
git config --global url."D:/catalyst-source/catalyst-funasr-runtime-private".insteadOf `
  "https://github.com/RupertLuo/catalyst-funasr-runtime-private"
# 跑完 workflow 后
git config --global --unset url."D:/catalyst-source/catalyst-funasr-runtime-private".insteadOf
```

前提是本地 clone 里有 workflow 要 checkout 的那个 commit。

**Mac 拉不到 GitHub。** `catalyst-macos-worker` 上 `git fetch` 报
`Could not read from remote repository`，SSH agent 转发也被拒。跨机同步代码走 git bundle：

```powershell
git bundle create /tmp/x.bundle <base>..main
scp /tmp/x.bundle catalyst-macos-worker:/tmp/
ssh catalyst-macos-worker 'cd ~/source/catalyst-funasr-runtime-private && \
  git fetch /tmp/x.bundle main:refs/remotes/bundle/main && git merge --ff-only refs/remotes/bundle/main'
```

**`gh secret set` 不带 `--body` 时从 stdin 读。** 在非交互环境里跑等于写了个**空字符串**，而
GitHub 只记录"secret 存在、何时更新"、不校验内容，`gh secret list` 看着一切正常。表现是 workflow
报 `CATALYST_SKILL_SIGNING_PRIVATE_KEY is required` 而你确信已经设过了。

## 6. 签名密钥

私钥是一把 **Ed25519** PEM，只存在于本仓库的 GitHub secret 里，**不落盘、不进任何仓库**。
公钥归档在 Workbench 的 `runtime/funasr-release.lock.json` 的 `signingPublicKeyPem` 字段。

### 生成 / 轮换

私钥全程只走管道，绝不写磁盘：

```bash
node -e "
const {generateKeyPairSync}=require('node:crypto');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
process.stderr.write(publicKey.export({type:'spki',format:'pem'}));   // 公钥 → 文件
process.stdout.write(privateKey.export({type:'pkcs8',format:'pem'})); // 私钥 → secret
" 2>newpub.pem | gh secret set CATALYST_SKILL_SIGNING_PRIVATE_KEY \
    --repo RupertLuo/catalyst-funasr-runtime-private
```

然后把 `newpub.pem` 的内容写进 lock 的 `signingPublicKeyPem`，`signingKeyId` 递进
（`runtime-release-root-YYYY-NN`），并用新 key ID 重新签名。

**funasr 是单钥模型，不需要过渡版本。** `catalyst-codex-private/docs/runtime/RELEASE.md` 描述的
「先让 trust set 同时含新旧公钥、再切 key ID」针对的是 Runtime 那套 trust set；funasr 的 lock 只有
单个 `signingKeyId` + `signingPublicKeyPem`，消费侧也是单钥比对，**表达不了"同时信任两把"**。
好在也不需要：lock 与 release 资产在同一次提交里原子更新，老客户端配老 lock 验老签名，新客户端配
新 lock 验新签名，没有交叉窗口。照搬 Runtime 那套流程只会白费一个版本。

### 历史

- `runtime-release-root-2026-01` —— 用到 v0.1.0-rc.7。私钥**去向不明**：两个仓库的 secret、
  Windows 凭据管理器、生产服务器、macOS 构建机、三个仓库里所有 `*.pem` 全部找过，均无；仓库里也
  没有任何生成或保管它的脚本与文档。rc.7 的签名对当时的公钥验证通过，说明真钥存在过，只是从未
  进入 secret——签名是在别处产生后手工上传的。
- `runtime-release-root-2026-02` —— 自 v0.1.0-rc.8 起启用，按上面的流程生成，私钥即刻写入 secret。

**教训**：私钥生成后必须**立刻**写进 GitHub secret，除此之外不留副本；公钥和生成方式写进本文档。
上一把钥就是因为"在某人手上、无记录"而丢失，最终只能轮换。
