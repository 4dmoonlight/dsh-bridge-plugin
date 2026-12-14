# dsh-cross-device

在 **DeepSeek Harness** 的「跨设备」可找到登录同一 Google 账号的设备。点击已配对且在线的设备，在新标签页打开它实际运行的 DSH Web（插件、侧栏、工作区和会话）。不镜像屏幕，不在本机重画会话界面。

配套服务端:[dsh-bridge-server](https://github.com/4dmoonlight/dsh-bridge-server)。

## 安装

从 0.5.1 起，Mac 插件仅支持 Apple 芯片。请使用原生 arm64 版本的 Node.js 和 DSH。

0.4.9 已在 DSH Web 0.3.0-rc.1 验证。新版使用宿主传入的登录身份，并通过本机回环地址完成中继登录。保留旧版 DSH 连接接口。

```bash
git clone https://github.com/4dmoonlight/dsh-bridge-plugin.git
cd dsh-bridge-plugin
./scripts/install.sh
```

脚本用 `dsh plugin add link:<本目录>` 把插件注册成 profile 的 pnpm 依赖，同时写进 `dsh.profile.bundles`，并清理旧版脚本留下的手写挂载行。默认装进 `~/.dsh/profiles/web`，装到别的 profile 时名字或路径都可以:

```bash
DSH_PROFILE=desktop ./scripts/install.sh
DSH_PROFILE=~/.dsh/profiles/desktop ./scripts/install.sh
```

插件以软链方式挂载，请保留克隆目录。更新 Bridge 后重新运行安装脚本，再重启 DSH。Electron 的 Desktop profile 使用桌面应用随附的 DSH CLI，可通过 `DSH_BIN` 指定其路径。

如需连接 AI-HUB 手机端，请单独安装 `dsh-mobile-plugin` 并在该插件中配对。

**重启 DSH 生效**，侧边栏会出现 `⇄` 图标。

### 插件更新

插件从本仓库的 `plugin-vX.Y.Z` 发布中获取更新。插件在启动后检查 GitHub，此后每六小时检查一次。「跨设备」会分别显示运行版本和最新发布版本，也可以手动检查。使用「打开 Web」连接到已配对的 Mac 后，在远程窗口打开「跨设备」，即可检查并一键更新那台 Mac 的插件。从 0.4.6 起，通过浏览器门户连接时，也可在远程「跨设备」页面查看目标机的当前运行版本和最新发布版本。目标机须已运行 0.4.3 或以上版本，且当前 DSH 配置支持安装。安装成功后，在目标机重启 DSH 并重新连接，运行版本就会更新。对于较旧的目标机，先在其本机升级一次。

新版弹窗提供发布说明和安装包。选择「稍后」可收起这个版本的弹窗，之后仍可点击「查看更新」。一键升级会将目标 profile 中以源码链接安装的插件切换到发布包。

## 独立会话同步配置

打开插件配置(或直接改 `~/.dsh/cross-device/config.json`,权限 0600):

```json
{
  "hub_url": "https://hub.example.com",
  "hub_token": "<hub 的实例 token>",
  "device_id": "<首次启动自动生成的 UUID>",
  "device_name": "<默认取主机名,可改>",
  "enabled": true
}
```

以上是原有会话同步配置；不要把实例令牌分发给其他设备。启用 Google 登录只需在 Hub 配一次 OAuth，之后两台机器在「跨设备」用同一个 Google 账号登录即可，无需实例令牌和邀请码。首次连接时，Hub 向同账号设备介绍证书指纹，插件在本机固定指纹。旧的会话同步接口（含 iOS）仍保留兼容，不授予远程打开权限。

### 打开原版 DSH Web

1. 在两台 Mac 上安装本部署的插件，在「跨设备」登录同一个 Google 账号。
2. 点击在线设备的「打开 Web」。两端通过双向 TLS 验证设备，自动协商可用线路。
3. 在设备行右侧点击「…」，选择「撤销设备」并确认，即可终止该设备的现有连接并撤销其 Web 凭据。

插件自动同步同账号设备的名称、指纹和连接方式。在「连接设置 → 同账号连接方式」可选择自动线路或仅使用加密 Hub。[Web 接入说明](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md)

### 自动连接和诊断

在「跨设备 → 连接设置」把「同账号连接方式」设为「自动选择」，把「本机首选线路」设为「自动选择（最低延迟）」。两端插件和 Hub 都支持时，插件会比较局域网、IPv6、XTCP、Tailcat、WebRTC、iroh、STCP 和加密 Hub 等可用线路，选择实测往返延迟最低的一条。设备行选中的系统 VPN 也参与比较，选「不使用 VPN」即可跳过。选择「仅使用加密 Hub 中继」可禁用其他线路。

自动模式下，连接期间每 10 分钟复测一次。网络不稳时立即复测，如果距上次检测还未超过 1 分钟，就等到超过 1 分钟再测。设备行会分别显示最近测得的往返延迟和建立连接所用的时间。

「本机首选线路」保存在当前浏览器，选择具体线路可跳过 VPN 和其他候选线路，失败时仍有中转兜底。下次打开 Web 时生效。Tailcat、WebRTC 和 iroh 显示的是传输方式，这些协议也可以走各自的中继。局域网和 IPv6 仅在加密协商期间临时监听本机地址，防火墙阻止入站时会继续尝试其他方式。

macOS 发布包从同一 GitHub Release 下载 arm64 网络组件，校验包内 SHA-256 后运行。以源码软链安装时，在两台 Mac 的仓库中执行 `npm run build:transports`，需要 Go 1.27.1+ 和最新稳定版 Rust。生成的 `.build/bridge-go` 用于 Tailcat 和 WebRTC，`.build/bridge-iroh` 用于 iroh。可用 `DSH_BRIDGE_GO_BIN` 和 `DSH_BRIDGE_IROH_BIN` 指定可信的本机可执行文件绝对路径。缺少组件时相应线路会跳过。XTCP 和 STCP 复用独立的 frpc 组件。

Tailcat 默认通过公共 DERP 协调并尝试升级到 UDP 直连，可设置 `DSH_BRIDGE_DERP_MAP_URL`。WebRTC 默认使用 Google STUN，可通过 `DSH_BRIDGE_ICE_SERVERS` 传入 ICE 服务器 JSON 数组配置自有 STUN/TURN。iroh 默认启用 n0 中继，可用 `DSH_BRIDGE_IROH_RELAY=off` 仅使用直接地址。公共协调和中继服务可以看到网络端点，插件之间的数据仍受固定证书的双向 TLS 保护。

登录 Google 后，插件向支持诊断的当前 Hub 批量上报连接事件、插件版本、耗时、错误分类和匿名连接编号。两端可以用同一个编号排查问题。上报字段不含设备名称、IP、凭据和会话内容。在本机打开「连接设置 → 连接诊断（近 24 小时）」查看同账号的成功、失败、回退统计和最近 100 条事件。Hub 数据库按每台设备最多 10,000 条、最长 7 天保留，系统日志按服务端策略轮转。离线时内存队列最多暂存 256 条，退出后可能丢失尚未上报的记录。

### 可选的系统 VPN

如需通过 VPN 直连，在访问端连接支持分流的系统 VPN，让普通应用继续走本机原有的有线或无线默认网络。在「跨设备 → 连接设置 → 管理 VPN 配置」选取隧道接口并填写目标 Mac 的内网 IP，然后在设备行选择该配置。插件只将到目标 Mac 的直连绑定到 VPN 接口。如果该服务给所有应用分配了私有网段路由，请勾选「允许其他应用使用系统 VPN 的内网分流路由」。如果系统 VPN 已接管公网流量，插件会跳过 VPN 直连。旧 Lima 配置需重新选择接口，曾运行虚拟机的 Mac 也需停用旧实例以释放内存。[VPN 设置与迁移](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md#private-vpn-lan-access)

## 卸载

```bash
./scripts/install.sh --uninstall
```

脚本会 `dsh plugin remove dsh-cross-device` 并移除残留软链。设备配置保留在 `~/.dsh/cross-device`，要彻底清除请手动删除。

## 工作方式

- 每 25 秒心跳,每 15 秒按文件 mtime 增量扫描 `~/.dsh/sessions`
- 新消息增量推送到 hub,按 `msg_id` 幂等去重
- 推送水位按 hub 地址隔离:换 hub 会重新全量推送
- 设备状态每 25 秒向 Hub 更新；Web 专属设备令牌独立于会话同步，只留在插件后端
- 插件 API 使用 DSH 的同源与所有者登录检查；更换会话同步 `hub_url` 必须重新提供 token

## 安全说明

hub 侧存的是**明文会话内容**,token 等同密码,可读全部会话。请只在自建 hub 上使用。

## 自检

```bash
node --check lib/scan.js
node scripts/selftest-scan.js   # 用本机真实会话文件验证解析
```
