#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-common.sh"

usage='用法：bash install.sh [--with-system-deps] [--chromium-archive <zip路径>]
可选环境变量：PLAYWRIGHT_DOWNLOAD_HOST（Playwright 镜像）、LOCAL_CHROMIUM_ARCHIVE_SHA256（校验 Chromium ZIP）、
  LOCAL_CHROMIUM_DOWNLOAD_RETRIES（默认 5）、LOCAL_CHROMIUM_DOWNLOAD_RETRY_DELAY（秒，默认 3）、
  PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT（毫秒）、LOCAL_CHROMIUM_ALLOW_HTTP=1（仅内网 http 镜像）'
system_deps=0
chromium_archive=""

while (( $# > 0 )); do
    case "$1" in
        --with-system-deps)
            system_deps=1
            shift
            ;;
        --chromium-archive)
            (( $# >= 2 )) || fail "$usage"
            chromium_archive="$2"
            shift 2
            ;;
        *)
            fail "$usage"
            ;;
    esac
done

check_platform
mkdir -p -- "$RUNTIME" || fail "请将完整 ZIP 解压到当前用户可写的目录。"
if ! select_node; then
    install_node
    select_node || fail "下载的 Node 无法在此系统启动。"
fi
check_payload
printf 'Node %s，Playwright %s\n' "$("$NODE" --version)" "$PW_VERSION"
if (( system_deps )); then
    [[ -f /etc/os-release ]] && grep -Eq '^(ID="?(debian|ubuntu)"?$|ID_LIKE=.*(debian|ubuntu))' /etc/os-release || \
        fail "自动安装系统库仅适用于 Debian 或 Ubuntu。请联系当前发行版的管理员。"
    "$NODE" "$CLI" install-deps chromium || fail "无法安装系统依赖。请让此云环境的管理员处理上方错误。"
fi
mkdir -p -- "$PLAYWRIGHT_BROWSERS_PATH"

if [[ -n $chromium_archive ]]; then
    plan=$(resolve_chromium_download_plan) || fail "无法获取 Playwright Chromium 安装路径。"
    target_dir=""
    while IFS= read -r line; do
        case "$line" in
            DIR=*) target_dir=${line#DIR=} ;;
        esac
    done <<< "$plan"
    [[ -n $target_dir ]] || fail "未解析到 Chromium 目标目录。"
    printf '使用本地压缩包离线安装 Chromium：%s\n' "$chromium_archive"
    place_chromium_archive "$chromium_archive" "$target_dir"
elif ! "$NODE" "$CLI" install --no-shell chromium; then
    printf '%s\n' 'Playwright 内置下载失败，自动切换至 curl 断点续传 + 校验 + 离线放置兜底流程…' >&2
    if ! install_chromium_fallback; then
        if [[ -x $(browser_path) ]]; then check_browser; fi
        exit 1
    fi
fi

run_smoke
printf '%s\n' '安装和本地浏览器测试通过。可用 bash doctor.sh 或 bash doctor.sh --network 再次核验。'
