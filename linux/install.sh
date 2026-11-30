#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-common.sh"

case "$#:${1:-}" in
    0:) system_deps=0 ;;
    1:--with-system-deps) system_deps=1 ;;
    *) fail '用法：bash install.sh [--with-system-deps]' ;;
esac
check_platform
mkdir -p -- "$RUNTIME" || fail "请将完整 ZIP 解压到当前用户可写的目录。"
if ! select_node; then
    install_node
    select_node || fail "下载的 Node 无法在此系统启动。"
fi
check_payload
printf 'Node %s，Playwright %s\n' "$("$NODE" --version)" "$PW_VERSION"
if (( system_deps )); then
    [[ -f /etc/os-release ]] && grep -Eq '^ID="?(debian|ubuntu)"?$' /etc/os-release || \
        fail "自动安装系统库仅适用于 Debian 或 Ubuntu。请联系当前发行版的管理员。"
    "$NODE" "$CLI" install-deps chromium || fail "无法安装系统依赖。请让此云环境的管理员处理上方错误。"
fi
mkdir -p -- "$PLAYWRIGHT_BROWSERS_PATH"
if ! "$NODE" "$CLI" install --no-shell chromium; then
    printf '%s\n' 'Playwright 安装失败。上方包括下载地址或系统错误。请检查网络、磁盘空间和解压目录写入权限后重试。' >&2
    if [[ -x $(browser_path) ]]; then check_browser; fi
    exit 1
fi
run_smoke
printf '%s\n' '安装和本地浏览器测试通过。可用 bash doctor.sh 再次核验。'
