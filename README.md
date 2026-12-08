# dsh-cross-device

在 **DeepSeek Harness** 的「跨设备」可找到登录同一 Google 账号的设备。点击已配对且在线的设备，在新标签页打开它实际运行的 DSH Web（插件、侧栏、工作区和会话）。不镜像屏幕，不在本机重画会话界面。

配套服务端:[dsh-bridge-server](https://github.com/4dmoonlight/dsh-bridge-server)。

## 安装

需要支持 Web 的 DSH（已用 0.2.2-rc.5 验证）。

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

插件以软链方式挂载，请保留克隆目录。更新 Bridge 后重新运行安装脚本，再重启 DSH。脚本按锁文件安装手机运行库和本机架构对应的网络组件。Electron 的 Desktop profile 使用桌面应用随附的 DSH CLI，可通过 `DSH_BIN` 指定其路径。

**重启 DSH 生效**，侧边栏会出现 `⇄` 图标。

### 插件更新

插件从本仓库的 `plugin-vX.Y.Z` 发布中获取更新。插件在启动后检查 GitHub，此后每六小时检查一次。「跨设备」会分别显示运行版本和最新发布版本，也可以手动检查。使用「打开 Web」连接到已配对的 Mac 后，在远程窗口打开「跨设备」，即可检查并一键更新那台 Mac 的插件。目标机须已运行 0.4.3 或以上版本，且当前 DSH 配置支持安装。安装成功后，在目标机重启 DSH 并重新连接，运行版本就会更新。对于较旧的目标机，先在其本机升级一次。

新版弹窗提供发布说明和安装包。选择「稍后」可收起这个版本的弹窗，之后仍可点击「查看更新」。一键升级会将目标 profile 中以源码链接安装的插件切换到发布包。

### AI-HUB 手机配对

1. 已安装独立版 `dsh-mobile-plugin` 的 profile 使用 `./scripts/install.sh --replace-mobile`。安装器先检查 Bridge 的依赖和挂载配置，再卸载该 profile 的独立插件。原来的手机身份、设备凭据和网络配置继续从同一 `DSH_HOME` 读取。
2. 打开本机「跨设备 → AI-HUB 手机配对」，点击「生成 AI-HUB 配对码」。首次使用时点击「启用手机连接并生成 AI-HUB 配对码」，再用 AI-HUB App 扫码。Mac 之间继续使用 Google 登录。
3. 「高级设置」显示已保存的手动直连地址。默认配对码使用手机插件发布的线路。在「管理线路和配对设备 → 自定义网络」中可查看 FRP 配置。FRP 启用并发布地址后，该地址会随配对码发给手机。

手机线路沿用上游的局域网发现、IPv4/IPv6、TCP、Tailcat/P2P、FRP、Cloudflare、ZeroNews、中转、长连接复用和切换逻辑。可用线路取决于两端能力和本机设置。

排查连接时，按复现时间查看本机 `~/.dsh/cross-device/connections.jsonl`。手机事件以 `mobile.` 开头，可查二维码请求、配对凭据签发以及 FRP 启停请求的 HTTP 状态和耗时。生成配对码时，浏览器控制台的 `mobile.pairing_status` 还会显示 FRP 是否已配置、启用、运行和报告地址。[连接诊断](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md#ai-hub-phone-diagnostics)

Bridge 通过 `ai-hub-mobile-runtime` 依赖固定上游版本，独立插件的 npm 和 OTA 自更新器不随 Bridge 启动。需要升级时，手动比较上游代码、更新依赖和锁文件，再运行 `node scripts/e2e-web.mjs --mobile`（在已初始化插件子模块的服务端仓库根目录运行）。当前基线为 MIT 许可的 [v0.5.164](https://github.com/WNLUO/dsh-mobile-plugin/tree/6027e3da48ac1d9d3a1067af2272150f164c0e6a)。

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
2. 点击在线设备的「打开 Web」。启用 STCP 的部署会自动配置 FRP，两端使用双向 TLS，加密 Hub 提供备用线路。
3. 选择「撤销设备」可终止该设备的现有连接并撤销其 Web 凭据。插件自动同步同账号设备的名称、指纹和连接方式。在「同账号连接方式」可选择自动线路或仅使用加密 Hub。[Web 接入说明](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md)

### 生成 AI-HUB 二维码

点击「生成 AI-HUB 配对码」，用 AI-HUB 手机端扫描。配对凭据由本机手机插件签发，二维码在当前页面显示。

如需通过 VPN 直连，在访问端连接支持分流的系统 VPN，让普通应用继续走本机原有的有线或无线默认网络。在「跨设备 → 管理 VPN 配置」选取隧道接口并填写目标 Mac 的内网 IP，然后在设备行选择该配置。插件只将到目标 Mac 的直连绑定到 VPN 接口。如果该服务给所有应用分配了私有网段路由，请勾选「允许其他应用使用系统 VPN 的内网分流路由」。如果系统 VPN 已接管公网流量，插件会回退到 FRP 或 Hub。旧 Lima 配置需重新选择接口，曾运行虚拟机的 Mac 也需停用旧实例以释放内存。[VPN 设置与迁移](https://github.com/4dmoonlight/dsh-bridge-server/blob/main/docs/WEB-ACCESS.md#private-vpn-lan-access)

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
