#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-common.sh"

check_platform
select_node || fail "未找到可用的 Node >=22.12。请先运行 bash install.sh。"
check_payload
printf '系统 %s，Node %s，Playwright %s\n' "$(uname -sm)" "$("$NODE" --version)" "$PW_VERSION"
run_smoke
