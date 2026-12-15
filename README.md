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

插件从本仓库的 `plugin-vX.Y.Z` 发布中获取更新。插件在启动后检查 GitHub，此后每六小时检查一次。「跨设备」会显示运行版本和最新发布版本，也可以手动检查。插件 0.5.7 起会核对当前 DSH 配置里实际安装的版本。若已通过其他窗口或命令行安装新版，面板会显示已安装版本并提示重启 DSH Web。重启并刷新页面后，新版才会生效。使用「打开 Web」连接到已配对的 Mac 后，在远程窗口打开「跨设备」，即可检查并一键更新那台 Mac 的插件。从 0.4.6 起，通过浏览器门户连接时，也可在远程「跨设备」页面查看目标机的当前运行版本和最新发布版本。目标机须已运行 0.4.3 或以上版本，且当前 DSH 配置支持安装。安装成功后，在目标机重启 DSH 并重新连接，运行版本就会更新。对于较旧的目标机，先在其本机升级一次。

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

插件同步同账号设备的名称和证书指纹。每台设备的首选线路单独保存在当前浏览器。[Web 接入说明](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md)

### 自动连接和诊断

在「跨设备」中，在线且已配对的设备会自动测速。自动模式显示推荐线路及其延迟。列表按实测延迟排序，最快的线路和推荐线路可能不同。点开设备行的线路下拉框可查看各条线路的延迟、重新测速或指定下次打开 Web 使用的线路。测速完成后，各条线路右侧会显示本轮实测的毫秒数，无法测通时会标出原因或「未测得」。本机还在运行 0.5.4 时，菜单会保留只读的 Hub 延迟，其他线路标为「未测」。此时请在本机重启已更新的 DSH Web 并刷新页面。连接后显示实际线路、当前延迟和上传下载量。

「连接诊断」按同账号设备汇总近 24 小时已上报的流量。访问端按线路记录浏览器和远程 Web 之间传输的字节，每分钟上报非零增量，连接结束时补记余量。流量包含 HTTP 和 WebSocket 数据，不含建连探测、加密和隧道开销。面板使用十进制单位，1 MB 为 1,000,000 字节。旧 Hub 不支持的指标会隐藏。

自动模式优先选择已确认的直连，其次尝试传输路径未确认的线路，最后才使用明确的中继。同一类线路按延迟从低到高选择。手选线路仍优先于自动策略。直连也需要 Hub 或协调服务交换信令，只有实际网页数据绕开中继。

WebRTC 以数据通道打开时最终选中的 ICE 候选对为准。任一端使用 TURN 时标为中继，两端都确认未使用 TURN 时标为直连。XTCP 访问端确认 UDP 打洞成功并校验证书后才标为直连。Tailcat 和 iroh 可能经过各自的中继，当前标为未确认。悬停查看可用的采样信息和 WebRTC 连通性检查延迟。直连不能保证互联网路由最短。

插件 0.5.6 与 Hub 0.2.10 支持在加密通道就绪后测量三次往返并取中位数，波动取最大值减最小值。旧端保留两次取平均。测速排除组件启动、协商和握手时间。测速使用临时通道，不会打开远控页面。只支持旧版测速的设备显示经 Hub 的往返延迟。测速失败仍可尝试打开。

同一设备的多次请求共用本轮结果。自动连接会复用一分钟内的推荐结果，若重连时实际路径发生变化，会优先尝试其他已测直连。连接期间每 10 分钟复测，网络不稳会提前复测，两轮测速的开始时间始终相隔超过 60 秒。

手动指定中继 Hub 后，正式连接只拨这条线路。手动指定其他线路时，失败后仍可回退到中继。局域网和 IPv6 仅在加密协商期间临时监听本机地址，防火墙阻止入站时会继续尝试其他方式。

macOS 发布包从同一 GitHub Release 下载 arm64 网络组件，校验包内 SHA-256 后运行。以源码软链安装时，在两台 Mac 的仓库中执行 `npm run build:transports`，需要 Go 1.27.1+ 和最新稳定版 Rust。生成的 `.build/bridge-go` 用于 Tailcat 和 WebRTC，`.build/bridge-iroh` 用于 iroh。可用 `DSH_BRIDGE_GO_BIN` 和 `DSH_BRIDGE_IROH_BIN` 指定可信的本机可执行文件绝对路径。缺少组件时相应线路会跳过。XTCP 和 STCP 复用独立的 frpc 组件。

Tailcat 默认通过公共 DERP 协调并尝试升级到 UDP 直连，可设置 `DSH_BRIDGE_DERP_MAP_URL`。WebRTC 默认使用 Google STUN，可通过 `DSH_BRIDGE_ICE_SERVERS` 传入 ICE 服务器 JSON 数组配置自有 STUN/TURN。iroh 默认启用 n0 中继，可用 `DSH_BRIDGE_IROH_RELAY=off` 仅使用直接地址。公共协调和中继服务可以看到网络端点，插件之间的数据仍受固定证书的双向 TLS 保护。

登录 Google 后，插件向支持诊断的当前 Hub 批量上报连接事件、插件版本、耗时、错误分类和匿名连接编号。两端可以用同一个编号排查问题。上报字段不含设备名称、IP、凭据和会话内容。在本机打开「跨设备 → 连接诊断（近 24 小时）」查看同账号的成功、失败、回退统计和最近 100 条事件。Hub 数据库按每台设备最多 10,000 条、最长 7 天保留，系统日志按服务端策略轮转。离线时内存队列最多暂存 256 条，退出后可能丢失尚未上报的记录。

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
