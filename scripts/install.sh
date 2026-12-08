#!/usr/bin/env bash
# dsh-cross-device 一键安装:把插件注册为 DSH profile 的 pnpm 依赖并挂载。
#
#   ./scripts/install.sh                        # 装进 web profile
#   DSH_PROFILE=desktop ./scripts/install.sh    # 装进别的 profile
#   ./scripts/install.sh --replace-mobile       # 接管已安装的 AI-HUB 手机插件
#   ./scripts/install.sh --uninstall            # 卸载
#
# 为什么不再"拷贝进 node_modules":拷贝进去的包对 pnpm 是多余包,任何一次
# `dsh plugin add` 或 dshmarket 安装都会把它清成 node_modules/.ignored。
# 改成 link: 依赖后,pnpm 把它当真实依赖保留,并自动挂进 dsh.profile.bundles。
set -euo pipefail

PKG_NAME="dsh-cross-device"
DSH_CLI="${DSH_BIN:-dsh}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILES_ROOT="$DSH_HOME_DIR/profiles"
STAMP="$(date +%Y%m%d-%H%M%S)"

case "${1:-}" in
  --replace-mobile) MODE="replace-mobile" ;;
  --uninstall) MODE="uninstall" ;;
  -h|--help)   MODE="help" ;;
  "")          MODE="install" ;;
  *)           printf 'error: 未知参数 %s\n' "$1" >&2; exit 2 ;;
esac

log()  { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }

# ---- 解析 profile ------------------------------------------------------------
RAW_PROFILE="${DSH_PROFILE:-web}"
case "$RAW_PROFILE" in
  /*) PROFILE_DIR="$RAW_PROFILE" ;;
  *)  PROFILE_DIR="$PROFILES_ROOT/$RAW_PROFILE" ;;
esac

PARENT_REAL="$(cd "$(dirname "$PROFILE_DIR")" 2>/dev/null && pwd || printf '%s' "$(dirname "$PROFILE_DIR")")"
ROOT_REAL="$(cd "$PROFILES_ROOT" 2>/dev/null && pwd || printf '%s' "$PROFILES_ROOT")"
if [ "$PARENT_REAL" = "$ROOT_REAL" ]; then
  PROFILE_NAME="$(basename "$PROFILE_DIR")"
else
  PROFILE_NAME=""
fi

require_profile() {
  command -v "$DSH_CLI" >/dev/null 2>&1 || die "找不到 DSH CLI: $DSH_CLI"
  [ -n "$PROFILE_NAME" ] || die "profile 目录必须在 $PROFILES_ROOT 下,或改用 DSH_PROFILE=<profile 名>;当前: $PROFILE_DIR"
  [ -f "$PROFILE_DIR/package.json" ] || die "找不到 profile: $PROFILE_DIR(先运行一次 dsh --profile $PROFILE_NAME)"
}

# ---- 清理旧版脚本留下的手写挂载行 --------------------------------------------
# 旧版把包拷贝进 node_modules 并往 cordis.patch.yml 追加一条 insert。
# 新版靠 bundle 挂载,那条 insert 会造成重复挂载,这里就地移除。
remove_legacy_insert() {
  local patch="$PROFILE_DIR/cordis.patch.yml"
  [ -f "$patch" ] || return 0
  grep -q "dsh-cross-device" "$patch" || return 0
  cp "$patch" "$patch.bak-cross-device-$STAMP"
  PATCH_FILE="$patch" STAMP="$STAMP" node <<'JS'
const fs = require("node:fs");
const file = process.env.PATCH_FILE;
const before = fs.readFileSync(file, "utf8");
const legacy = /\n#[^\n]*跨设备会话互联插件[^\n]*\n- insert:\n[ \t]+- id: dsh-cross-device\n[ \t]+name: 'dsh-cross-device'\n/;
const after = before.replace(legacy, "\n");
if (after === before) {
  process.stdout.write("  未发现旧版手写挂载行\n");
} else {
  fs.writeFileSync(file, after);
  process.stdout.write("  已移除旧版手写挂载行(备份: cordis.patch.yml.bak-cross-device-" + process.env.STAMP + ")\n");
}
if (/\n- insert:\n[ \t]+- id: dsh-cross-device\n/.test(after)) {
  process.stdout.write("  警告: cordis.patch.yml 仍含手写挂载,可能导致重复挂载\n");
}
JS
}

# ---- 校验 --------------------------------------------------------------------
verify_mount() {
  node - "$PROFILE_DIR" <<'JS'
const { createRequire } = require('node:module')
const { join } = require('node:path')
const req = createRequire(join(process.argv[2], 'package.json'))
const bundles = req('./package.json').dsh?.profile?.bundles || []
if (bundles.filter(name => name === 'dsh-cross-device').length !== 1) process.exit(1)
req.resolve('dsh-cross-device/mobile')
JS
  # Electron owns desktop config composition; CLI --dump-config rejects it.
  if [ "$PROFILE_NAME" != desktop ]; then
    "$DSH_CLI" --profile "$PROFILE_NAME" --dump-config | awk '
      $1 == "name:" && $2 == "dsh-cross-device" { bridge++ }
      $1 == "name:" && $2 == "dsh-cross-device/mobile" { mobile++ }
      END { exit !(bridge == 1 && mobile == 1) }'
  fi
}

# ---- 安装 --------------------------------------------------------------------
install_plugin() {
  require_profile
  step "安装 $PKG_NAME -> $PROFILE_DIR"
  # pnpm does not install transitive packages for a link: dependency.
  # Keep the package lock and platform-specific transport binaries in the clone.
  ( cd "$SRC" && npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund )
  ( cd "$SRC" && node --input-type=module <<'JS'
const base = import.meta.resolve('ai-hub-mobile-runtime/package.json')
await import(new URL('lib/impl.js', base))
await import(new URL('lib/shell/transport-host.js', base))
JS
  )

  # 旧版脚本会留下真实目录,pnpm 无法用软链覆盖它
  local dest="$PROFILE_DIR/node_modules/$PKG_NAME"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    log "移除旧版拷贝安装: $dest"
    rm -rf "$dest"
  fi

  remove_legacy_insert

  ( cd "$PROFILE_DIR" && "$DSH_CLI" plugin --profile "$PROFILE_NAME" add "link:$SRC" )

  step "校验"
  verify_mount
  if [ "$MODE" = "replace-mobile" ] && node -e '
    const p = require(process.argv[1])
    process.exit(p.dependencies?.["dsh-mobile-plugin"] || p.dsh?.profile?.bundles?.includes("dsh-mobile-plugin") ? 0 : 1)
  ' "$PROFILE_DIR/package.json"; then
    ( cd "$PROFILE_DIR" && "$DSH_CLI" plugin --profile "$PROFILE_NAME" remove dsh-mobile-plugin )
    verify_mount
    node -e '
      const p = require(process.argv[1])
      if (p.dependencies?.["dsh-mobile-plugin"] || p.dsh?.profile?.bundles?.includes("dsh-mobile-plugin")) process.exit(1)
    ' "$PROFILE_DIR/package.json"
  fi
  log "插件软链到 ${SRC}。更新克隆后请重新运行安装脚本并重启 DSH。"
}

# ---- 卸载 --------------------------------------------------------------------
uninstall_plugin() {
  require_profile
  step "卸载 $PKG_NAME <- $PROFILE_DIR"
  remove_legacy_insert
  if ! ( cd "$PROFILE_DIR" && "$DSH_CLI" plugin --profile "$PROFILE_NAME" remove "$PKG_NAME" ); then
    log "pnpm 未删除依赖(可能本就未安装)"
  fi
  rm -rf "$PROFILE_DIR/node_modules/$PKG_NAME" 2>/dev/null || true
  log "已卸载。重启 DSH 生效。"
  log "设备配置保留在 $DSH_HOME_DIR/cross-device,如需彻底清除请手动删除"
}

case "$MODE" in
  help) usage; exit 0 ;;
  install|replace-mobile)
    install_plugin
    cat <<'EOF'

完成。重启 DSH 后:
  1. 刷新页面,侧边栏出现 ⇄ 图标
  2. 手机使用「AI-HUB 手机配对」扫码，两台 Mac 使用「Google 登录」
EOF
    ;;
  uninstall) uninstall_plugin ;;
esac
