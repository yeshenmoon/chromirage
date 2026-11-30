#!/usr/bin/env bash
# Shared by install.sh, doctor.sh and run.sh. Keep all managed runtime files in the bundle.
set -euo pipefail

BUNDLE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
RUNTIME="$BUNDLE/.runtime"
export PLAYWRIGHT_BROWSERS_PATH="$RUNTIME/browsers"
CLI="$BUNDLE/node_modules/playwright/cli.js"
NODE_VERSION=v24.22.3
PW_VERSION=1.65.1

fail() { printf '错误：%s\n' "$*" >&2; exit 1; }

check_platform() {
    [[ $(uname -s) == Linux ]] || fail "此安装包适用于 Linux。当前系统为 $(uname -s)。"
    case "$(uname -m)" in
        x86_64|amd64) NODE_ARCH=x64 ;;
        aarch64|arm64) NODE_ARCH=arm64 ;;
        *) fail "当前 CPU 架构 $(uname -m) 不在本包支持的 x64 / arm64 范围内。" ;;
    esac
    local libc major minor
    libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
    if [[ ! $libc =~ ^glibc[[:space:]]+([0-9]+)\.([0-9]+) ]]; then
        fail "需要采用 glibc 的 Linux 和 getconf 工具。Alpine/musl 环境请改用 Debian 或 Ubuntu 工作环境。"
    fi
    major=${BASH_REMATCH[1]}
    minor=${BASH_REMATCH[2]}
    (( major > 2 || (major == 2 && minor >= 28) )) || fail "检测到 $libc；官方 Node 运行时至少需要 glibc 2.28。"
    LOCAL_NODE="$RUNTIME/node-$NODE_VERSION-linux-$NODE_ARCH"
}

node_usable() {
    [[ -n $1 && -x $1 ]] && "$1" -e '
        const [major, minor] = process.versions.node.split(".").map(Number);
        process.exit((major > 22 || (major === 22 && minor >= 12)) ? 0 : 1);
    ' >/dev/null 2>&1
}

select_node() {
    local found
    found=$(type -P node || true)
    if node_usable "$found"; then NODE="$found"; return 0; fi
    if node_usable "$LOCAL_NODE"; then NODE="$LOCAL_NODE"; return 0; fi
    return 1
}

install_node() (
    local stage archive checksum digest name url
    for tool in curl tar gzip mktemp; do
        command -v "$tool" >/dev/null || fail "缺少下载或解压 Node 所需的命令 $tool。也可以提前提供 Node >=22.12。"
    done
    stage=$(mktemp -d "$RUNTIME/.node.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    name="node-$NODE_VERSION-linux-$NODE_ARCH"
    archive="$stage/$name.tar.gz"
    url="https://nodejs.org/dist/$NODE_VERSION/$name.tar.gz"
    # Published in https://nodejs.org/dist/v24.22.3/SHASUMS256.txt.
    case "$NODE_ARCH" in
        x64)   checksum=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 ;;
        arm64) checksum=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8 ;;
    esac
    printf '下载官方 Node %s (%s)…\n' "$NODE_VERSION" "$NODE_ARCH"
    curl --proto '=https' --proto-redir '=https' -fL --retry 2 --connect-timeout 15 --max-time 900 \
        "$url" -o "$archive" || fail "下载失败。请检查此环境能否访问 $url，然后重试。"
    if command -v sha256sum >/dev/null; then
        digest=$(sha256sum "$archive")
    elif command -v shasum >/dev/null; then
        digest=$(shasum -a 256 "$archive")
    else
        fail "校验 Node 需要 sha256sum 或 shasum。"
    fi
    [[ ${digest%% *} == "$checksum" ]] || fail "官方 Node 下载文件的 SHA-256 校验失败。请重新下载。"
    tar -xzOf "$archive" "$name/bin/node" > "$stage/node" || fail "无法解压 Node。"
    chmod 755 "$stage/node"
    "$stage/node" --version || fail "此 Linux 无法执行官方 Node。请检查上方系统加载器错误和目录的执行权限。"
    mv -f -- "$stage/node" "$LOCAL_NODE"
)

check_payload() {
    [[ -f $CLI && -f $BUNDLE/smoke.mjs && -f $BUNDLE/check-profiles.mjs ]] || fail "解压内容不完整，请重新解压整个安装包。"
    "$NODE" -e '
        const [base, expected] = process.argv.slice(1);
        for (const name of ["playwright", "playwright-core"]) {
            const pkg = require(base + "/node_modules/" + name + "/package.json");
            if (pkg.version !== expected) throw Error(name + ": expected " + expected + ", got " + pkg.version);
        }
        for (const [name, version] of [["standard-chromium-local","1.1.0"],["cloakbrowser","1.1.0-local.0"]]) {
            const pkg = require(base + "/node_modules/" + name + "/package.json");
            if (pkg.version !== version) throw Error(name + ": expected " + version + ", got " + pkg.version);
        }
    ' "$BUNDLE" "$PW_VERSION" || fail "模块版本不匹配，请使用本 ZIP 随附的模块。"
}

browser_path() {
    "$NODE" -e 'console.log(require(process.argv[1] + "/node_modules/playwright").chromium.executablePath())' "$BUNDLE"
}

system_deps_hint() {
    printf '%s\n' '如缺少系统共享库，请让云环境管理员在支持的 Debian/Ubuntu 上明确执行 bash install.sh --with-system-deps。' >&2
}

check_browser() {
    local chrome libs missing
    chrome=$(browser_path)
    [[ -x $chrome ]] || fail "Chromium 缺失或不可执行：$chrome。请运行 bash install.sh。"
    printf 'Chromium 程序 %s\n' "$chrome"
    if command -v ldd >/dev/null; then
        libs=$(LC_ALL=C ldd "$chrome" 2>&1) || {
            printf '%s\n' "$libs" >&2
            fail "系统加载器无法解析 Chromium 的依赖。"
        }
        missing=$(printf '%s\n' "$libs" | awk '/not found/ {print}')
        if [[ -n $missing ]]; then
            printf '系统加载器报告缺失或不匹配的共享库：\n%s\n' "$missing" >&2
            system_deps_hint
            return 1
        fi
    fi
}

run_smoke() {
    check_browser
    printf '用本地页面验证 Chromium 启动、页面操作和关闭…\n'
    "$NODE" "$BUNDLE/smoke.mjs" || {
        printf '%s\n' '真实浏览器测试失败。请根据上面的 Playwright 和 Chromium 错误判断是系统库、进程权限、内存还是执行目录问题。' >&2
        return 1
    }
}
