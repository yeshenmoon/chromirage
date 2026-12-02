#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-common.sh"

check_platform
select_node || fail "未找到可用的 Node >=22.12。请先运行 bash install.sh。"
check_payload

if [[ "${1:-}" == "--network" ]]; then
    shift
    [[ -f "$BUNDLE/network-doctor.mjs" ]] || fail "缺少 network-doctor.mjs，请重新解压整个安装包。"
    check_browser >&2
    exec "$NODE" "$BUNDLE/network-doctor.mjs" "$@"
fi

if [[ "${1:-}" == "--fingerprint" ]]; then
    shift
    [[ -f "$BUNDLE/fingerprint-check.mjs" ]] || fail "缺少 fingerprint-check.mjs，请重新解压整个安装包。"
    check_browser >&2
    exec "$NODE" "$BUNDLE/fingerprint-check.mjs" "$@"
fi

if (( $# > 0 )); then
    fail '用法：bash doctor.sh [--network [--proxy <url>]... [--region <CC>] [--geoip] [--timeout <ms>] [--settle <ms>] [--max-settle <ms>] [--retries <n>] [--ca-cert <pem>] [--xvfb] [--headful] [--stealth] [--webrtc] [url ...]] | [--fingerprint [--proxy <url>]... [--region <CC>] [--geoip] [--ca-cert <pem>] [--headful|--xvfb] [--stealth] [--webrtc]]'
fi

printf '系统 %s，Node %s，Playwright %s\n' "$(uname -sm)" "$("$NODE" --version)" "$PW_VERSION"
run_smoke
