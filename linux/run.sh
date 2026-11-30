#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-common.sh"

check_platform
select_node || fail "找不到 Node >=22.12。请先运行 bash install.sh。"
check_payload
if (( $# == 0 )); then run_smoke; exit 0; fi
exec "$NODE" "$@"
