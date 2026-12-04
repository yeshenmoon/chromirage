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
    (( 10#$major > 2 || (10#$major == 2 && 10#$minor >= 28) )) || fail "检测到 $libc；官方 Node 运行时至少需要 glibc 2.28。"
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
        digest=$(sha256sum < "$archive")
    elif command -v shasum >/dev/null; then
        digest=$(shasum -a 256 < "$archive")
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
    [[ -f $CLI && -f $BUNDLE/smoke.mjs && -f $BUNDLE/check-profiles.mjs && -f $BUNDLE/network-doctor.mjs && -f $BUNDLE/fingerprint-check.mjs && -f $BUNDLE/node_modules/standard-chromium-local/proxy.js && -f $BUNDLE/node_modules/standard-chromium-local/runtime.js && -f $BUNDLE/node_modules/standard-chromium-local/diagnostics.js && -f $BUNDLE/node_modules/standard-chromium-local/tls-trust.js && -f $BUNDLE/node_modules/standard-chromium-local/pool.js && -f $BUNDLE/node_modules/standard-chromium-local/geoip.js && -f $BUNDLE/node_modules/standard-chromium-local/proxy-router.js && -f $BUNDLE/node_modules/standard-chromium-local/profiles.js && -f $BUNDLE/node_modules/standard-chromium-local/webrtc.js && -f $BUNDLE/node_modules/standard-chromium-local/stealth.js && -f $BUNDLE/node_modules/standard-chromium-local/fingerprint.js && -f $BUNDLE/node_modules/standard-chromium-local/consistency.js && -f $BUNDLE/node_modules/standard-chromium-local/behavior.js && -f $BUNDLE/node_modules/standard-chromium-local/challenge.js ]] || fail "解压内容不完整，请重新解压整个安装包。"
    "$NODE" -e '
        const [base, expected] = process.argv.slice(1);
        for (const name of ["playwright", "playwright-core"]) {
            const pkg = require(base + "/node_modules/" + name + "/package.json");
            if (pkg.version !== expected) throw Error(name + ": expected " + expected + ", got " + pkg.version);
        }
        for (const [name, version] of [["standard-chromium-local","1.2.0"],["cloakbrowser","1.2.0-local.0"]]) {
            const pkg = require(base + "/node_modules/" + name + "/package.json");
            if (pkg.version !== version) throw Error(name + ": expected " + version + ", got " + pkg.version);
        }
    ' "$BUNDLE" "$PW_VERSION" || fail "模块版本不匹配，请使用本 ZIP 随附的模块。"
}

sha256_file() {
    local file="$1" digest
    if command -v sha256sum >/dev/null; then
        digest=$(sha256sum < "$file")
    elif command -v shasum >/dev/null; then
        digest=$(shasum -a 256 < "$file")
    else
        fail "校验文件需要 sha256sum 或 shasum。"
    fi
    printf '%s\n' "${digest%% *}"
}

verify_zip_archive() {
    local archive="$1" actual expected
    [[ -f $archive && -s $archive ]] || fail "压缩包不存在或为空：$archive"
    actual=$(sha256_file "$archive")
    printf '压缩包 SHA-256：%s\n' "$actual"
    if [[ -n ${LOCAL_CHROMIUM_ARCHIVE_SHA256:-} ]]; then
        expected=$(printf '%s' "$LOCAL_CHROMIUM_ARCHIVE_SHA256" | tr 'A-F' 'a-f')
        [[ $actual == "$expected" ]] || fail "压缩包 SHA-256 校验失败：期望 $expected，实际 $actual。"
    fi
    if command -v unzip >/dev/null; then
        unzip -tq "$archive" >/dev/null || fail "ZIP 完整性校验失败（unzip -tq）：$archive"
    elif command -v python3 >/dev/null; then
        python3 -m zipfile -t "$archive" >/dev/null || fail "ZIP 完整性校验失败（python3 zipfile）：$archive"
    else
        fail "校验和解压 Chromium ZIP 需要 unzip 或 python3。"
    fi
}

extract_zip_archive() {
    local archive="$1" dest="$2"
    if command -v unzip >/dev/null; then
        unzip -oq "$archive" -d "$dest"
    elif command -v python3 >/dev/null; then
        python3 -c '
import os, stat, sys, zipfile
archive, dest = sys.argv[1], os.path.realpath(sys.argv[2])
dir_modes = []
with zipfile.ZipFile(archive, "r") as zf:
    for info in zf.infolist():
        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode):
            raise SystemExit(f"refusing symlink entry in archive: {info.filename}")
        norm = os.path.normpath(info.filename)
        if os.path.isabs(info.filename) or norm == ".." or norm.startswith(".." + os.sep):
            raise SystemExit(f"refusing unsafe path in archive: {info.filename}")
        target = os.path.realpath(os.path.join(dest, norm))
        if target != dest and not target.startswith(dest + os.sep):
            raise SystemExit(f"refusing escaping path in archive: {info.filename}")
        extracted = zf.extract(info, dest)
        if mode:
            if info.is_dir():
                dir_modes.append((extracted, mode & 0o777))
            elif stat.S_ISREG(mode) or (mode & 0o170000) == 0:
                os.chmod(extracted, mode & 0o777)
for dpath, dmode in reversed(dir_modes):
    os.chmod(dpath, dmode)
' "$archive" "$dest"
    else
        fail "解压 Chromium ZIP 需要 unzip 或 python3。"
    fi
}

resolve_chromium_download_plan() {
    # Emits:
    #   DIR=<install_location>
    #   URL=<url1>
    #   URL=<url2> ...
    # Parsed from the real output of: playwright install --dry-run --no-shell chromium, e.g.
    #   Chrome for Testing 159.0.8154.6 (playwright chromium v1255)
    #     Install location:    <PLAYWRIGHT_BROWSERS_PATH>/chromium-1255
    #     Download url:        https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip
    #     Download fallback 1: ...
    # Chrome for Testing URLs gain a Google Cloud Storage mirror as the last fallback.
    local dry_output
    dry_output=$("$NODE" "$CLI" install --dry-run --no-shell chromium 2>&1) || return 1
    "$NODE" -e '
        const text = process.argv[1];
        const blocks = text.split(/\r?\n[ \t]*\r?\n/);
        const block =
            blocks.find(b => /\(playwright chromium v\d+\)/i.test(b)) ||
            blocks.find(b => /\bplaywright chromium\b(?![-\w])/i.test(b)) ||
            "";
        let dir = "";
        const urls = [];
        const gcs = [];
        for (const rawLine of block.split(/\r?\n/)) {
            const line = rawLine.trim();
            const locMatch = /^Install location:\s*(.+)$/i.exec(line);
            if (locMatch) dir = locMatch[1].trim();
            const urlMatch = /^Download (?:url|fallback \d+):\s*(https?:\/\/\S+)$/i.exec(line);
            if (urlMatch) {
                const u = urlMatch[1].trim();
                if (!urls.includes(u)) urls.push(u);
                const cft = /\/builds\/cft\/(\d[^\/?#]*\/linux64\/chrome-linux64\.zip)$/.exec(u.split(/[?#]/)[0]);
                if (cft) {
                    const mirror = "https://storage.googleapis.com/chrome-for-testing-public/" + cft[1];
                    if (!gcs.includes(mirror)) gcs.push(mirror);
                }
            }
        }
        for (const u of gcs) if (!urls.includes(u)) urls.push(u);
        if (!dir || urls.length === 0) process.exit(1);
        console.log("DIR=" + dir);
        for (const u of urls) console.log("URL=" + u);
    ' "$dry_output"
}

place_chromium_archive() (
    # Verifies, extracts into a staging directory, validates the browser executable, and only then swaps the
    # staged tree into place, so an incomplete or wrong archive never replaces a working install.
    local archive="$1" target_dir="$2" stage backup chrome rel mode
    verify_zip_archive "$archive"
    set -euo pipefail
    mkdir -p -- "$PLAYWRIGHT_BROWSERS_PATH" || fail "无法创建 $PLAYWRIGHT_BROWSERS_PATH。"
    stage=$(mktemp -d "$PLAYWRIGHT_BROWSERS_PATH/.chromium-stage.XXXXXXXX") || fail "无法在 $PLAYWRIGHT_BROWSERS_PATH 创建临时解压目录。"
    trap 'rm -rf -- "$stage"' EXIT
    mode=$(printf '%03o' $(( 0777 & ~$(umask) )))
    chmod "$mode" -- "$stage" || true
    printf '正在解压 Chromium 到 %s…\n' "$target_dir"
    extract_zip_archive "$archive" "$stage" || fail "解压 Chromium 压缩包失败。"
    chrome=$(browser_path)
    case "$chrome" in
        "$target_dir"/*) rel=${chrome#"$target_dir"/} ;;
        *) fail "Playwright 报告的 Chromium 路径 $chrome 不在安装目录 $target_dir 内。" ;;
    esac
    [[ -f $stage/$rel ]] || fail "压缩包中缺少 $rel。请确认它是与 Playwright $PW_VERSION 匹配的 Chromium ZIP（Chrome for Testing linux64）。"
    chmod 755 -- "$stage/$rel" 2>/dev/null || true
    [[ -x $stage/$rel ]] || fail "解压后的 Chromium 不可执行：$stage/$rel。请检查目录是否以 noexec 方式挂载。"
    : > "$stage/INSTALLATION_COMPLETE" || fail "无法写入 $stage/INSTALLATION_COMPLETE。"
    backup=""
    if [[ -e $target_dir ]]; then
        backup=$(mktemp -d "${target_dir}.old.XXXXXXXX") || fail "无法创建备份目录。"
        rmdir -- "$backup"
        mv -- "$target_dir" "$backup" || fail "无法备份现有的 $target_dir。"
    fi
    if ! mv -- "$stage" "$target_dir"; then
        if [[ -n $backup && -e $backup ]]; then mv -- "$backup" "$target_dir" || true; fi
        fail "无法将解压后的 Chromium 移动到 $target_dir。"
    fi
    if [[ -n $backup && -e $backup ]]; then rm -rf -- "$backup"; fi
    printf 'Chromium 已就位：%s\n' "$target_dir/$rel"
)

file_size() {
    if [[ -f $1 ]]; then wc -c < "$1" | tr -d '[:space:]'; else printf '0'; fi
}

positive_int() {
    # positive_int <value> <default>
    if [[ $1 =~ ^[0-9]+$ ]] && (( 10#$1 > 0 )); then printf '%s' "$((10#$1))"; else printf '%s' "$2"; fi
}

download_resumable() {
    # download_resumable <url> <archive>: resumes with curl -C -, retries transient failures, restarts when the
    # server cannot resume. Works on old curl (retries are explicit). Returns 0 when curl finished the transfer.
    local url="$1" archive="$2" attempts delay connect_timeout attempt rc code size
    local -a proto=(--proto '=https' --proto-redir '=https')
    case "${LOCAL_CHROMIUM_ALLOW_HTTP:-}" in
        1|true|yes) proto=(--proto '=http,https' --proto-redir '=http,https') ;;
    esac
    attempts=$(positive_int "${LOCAL_CHROMIUM_DOWNLOAD_RETRIES:-5}" 5)
    delay=${LOCAL_CHROMIUM_DOWNLOAD_RETRY_DELAY:-3}
    [[ $delay =~ ^[0-9]+$ ]] || delay=3
    connect_timeout=20
    if [[ ${PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT:-} =~ ^[0-9]+$ ]] && (( 10#$PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT > 0 )); then
        connect_timeout=$(( (10#$PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT + 999) / 1000 ))
    fi
    for (( attempt = 1; attempt <= attempts; attempt++ )); do
        size=$(file_size "$archive")
        printf '下载尝试 %d/%d（已有 %s 字节，%s）：%s\n' "$attempt" "$attempts" "$size" \
            "$([[ $size == 0 ]] && echo 从头开始 || echo 断点续传)" "$url"
        rc=0
        code=$(curl "${proto[@]}" -fL -C - --connect-timeout "$connect_timeout" \
            --speed-time 30 --speed-limit 1024 --max-time 3600 \
            -w '%{http_code}' "$url" -o "$archive") || rc=$?
        case $rc in
            0) return 0 ;;
            33)
                printf '服务端不支持续传（curl 33），清理分片后从头下载…\n' >&2
                rm -f -- "$archive"
                ;;
            22)
                case "${code:-000}" in
                    416)
                        printf '服务端返回 416：本地文件已完整，进入校验。\n' >&2
                        return 0
                        ;;
                    400|401|403|404|405|410)
                        printf '服务端返回 HTTP %s，此下载地址不可用。\n' "$code" >&2
                        return 1
                        ;;
                    *) printf '服务端返回 HTTP %s，稍后重试…\n' "${code:-000}" >&2 ;;
                esac
                ;;
            1|2|3|4|5|6|7|8|9|10|11) # unsupported protocol, init failure, bad URL, DNS and connect errors
                if (( rc <= 3 )); then
                    printf 'curl 无法使用该地址（退出码 %d）。\n' "$rc" >&2
                    return 1
                fi
                printf '连接失败（curl 退出码 %d），稍后重试…\n' "$rc" >&2
                ;;
            *) printf '下载中断（curl 退出码 %d），已有 %s 字节将用于续传…\n' "$rc" "$(file_size "$archive")" >&2 ;;
        esac
        (( attempt < attempts )) && sleep "$delay"
    done
    return 1
}

install_chromium_fallback() {
    command -v curl >/dev/null || fail "断点续传兜底下载需要 curl。也可手动下载后执行 bash install.sh --chromium-archive <zip路径>。"
    local plan target_dir="" line url archive downloaded=0 round had_partial verify_out
    local -a urls=()
    plan=$(resolve_chromium_download_plan) || fail "无法从 Playwright 获取 Chromium 下载地址和目标目录。"
    while IFS= read -r line; do
        case "$line" in
            DIR=*) target_dir=${line#DIR=} ;;
            URL=*) urls+=("${line#URL=}") ;;
        esac
    done <<< "$plan"
    [[ -n $target_dir && ${#urls[@]} -gt 0 ]] || fail "Playwright 未返回有效的 Chromium 下载信息。"

    mkdir -p -- "$RUNTIME/.downloads" || fail "无法创建下载缓存目录 $RUNTIME/.downloads。"
    archive="$RUNTIME/.downloads/$(basename -- "$target_dir")-$(basename -- "${urls[0]%%\?*}")"
    printf 'Chromium 目标目录：%s\n分片文件：%s\n候选下载源（按顺序）：\n' "$target_dir" "$archive"
    printf '  %s\n' "${urls[@]}"

    for url in "${urls[@]}"; do
        for round in 1 2; do
            had_partial=0
            [[ -s $archive ]] && had_partial=1
            if ! download_resumable "$url" "$archive"; then
                printf '从 %s 下载未完成，保留已下载的 %s 字节以便续传或切换镜像。\n' "$url" "$(file_size "$archive")" >&2
                break
            fi
            if verify_out=$( (verify_zip_archive "$archive") 2>&1 ); then
                printf '%s\n' "$verify_out"
                downloaded=1
                break 2
            fi
            printf '%s\n' "$verify_out" >&2
            printf '下载的压缩包校验失败，已删除。\n' >&2
            rm -f -- "$archive"
            (( had_partial == 1 )) || break
            printf '该文件由续传拼接而成，改为从头完整下载一次…\n' >&2
        done
    done

    (( downloaded == 1 )) || fail "所有镜像源均下载失败。已保留 $archive 以便重新运行 bash install.sh 续传，或手动下载后执行 bash install.sh --chromium-archive <zip路径>（可用 LOCAL_CHROMIUM_ARCHIVE_SHA256 校验）。"
    place_chromium_archive "$archive" "$target_dir" || return 1
    rm -f -- "$archive"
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
