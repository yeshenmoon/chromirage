# 发布清单（Release checklist）

适用版本：1.3.0。目标是一次性产出 5 个平台、可校验、可回滚的发行物。

## 0. 发布前必须知道的事实

- 固定浏览器是 **Chromium r1255 / 159.0.8154.6**。`cli/paths.js`、`node_modules/playwright-core/browsers.json`、
  Python 的 `playwright==1.65.2` 必须仍然指向它；构建脚本会直接拒绝不一致的构建。
- SEA 产物内嵌 **Node v26.14.0** 官方二进制，构建时下载并做 SHA256 校验，首次构建需要网络。
- `.pkg` 可以用 `pkgbuild`/`productbuild` 真实生成，但**默认只做 ad-hoc 签名**；Developer ID 签名和
  公证需要 Apple 证书，见 §5。
- Windows 只有 zip + `install.ps1`，没有 MSI；1.3.0 不做假的 MSI。
- 构建脚本只在**当前主机**上实际执行产物，其他目标只构建。`manifest.json` 的
  `verifications[].executed` 是区分“跑过”和“只构建”的唯一依据，不要手改。

## 1. 版本一致性

同时修改并确认以下 5 处（构建会校验前 4 处）：

| 文件 | 字段 |
|---|---|
| `package.json`（根） | `version` |
| `packages/standard-chromium-local/package.json` | `version` |
| `packages/standard-chromium-local/cli/version.js` | `export const VERSION = "x.y.z"` |
| `python/pyproject.toml` | `version` |
| `CHANGELOG.md` | 新版本小节 |

另外搜索并更新文档里的版本号与产物名：

```sh
rg '1\.2\.0|1\.3\.0' README.md docs RELEASE.md python/README.md packages/*/README.md
```

## 2. 干净构建

```sh
cd /path/to/local-chromium          # 必须在发布用的 worktree/checkout
npm ci                              # 需要 playwright 1.65.1、esbuild、postject
npm test                            # 32 个测试文件，全部离线
npm run build:dist                  # 5 个目标；默认 /usr/local 前缀
npm run verify:dist -- --full       # 校验归档、SHA256、manifest，并执行主机产物
```

只想重建 macOS：

```sh
node scripts/build-dist.mjs --targets darwin-arm64,darwin-x64
node scripts/verify-dist.mjs --full
```

构建选项：

| 选项 | 作用 |
|---|---|
| `--targets all\|darwin-arm64,...` | 目标子集 |
| `--prefix /usr/local` | pkg/deb 的安装前缀（pkg 默认 `/usr/local`） |
| `--version X.Y.Z` | 覆盖构建版本，仍会与 manifest 校验 |
| `--no-pkg` / `--no-deb` | 跳过 pkg/deb（跨平台构建时用） |
| `--skip-download` | 复用 `.cache/node` 里已校验的 Node 运行时 |
| `--no-clean` | 保留 `dist/build`、`dist/stage` 便于排查 |

产物（1.3.0 实际大小见发布说明）：

```
dist/LocalChromium-1.3.0-darwin-arm64.pkg
dist/LocalChromium-1.3.0-darwin-x64.pkg
dist/lc-1.3.0-darwin-arm64.tar.gz
dist/lc-1.3.0-darwin-x64.tar.gz
dist/lc-1.3.0-linux-x64.tar.gz
dist/lc-1.3.0-linux-arm64.tar.gz
dist/lc_1.3.0_amd64.deb
dist/lc_1.3.0_arm64.deb
dist/lc-1.3.0-win32-x64.zip
dist/lc-1.3.0.cjs                 # Node >= 20 便携包
dist/SHA256SUMS
dist/manifest.json
```

## 3. 产物自检

```sh
cd dist && shasum -a 256 -c SHA256SUMS && cd ..
node scripts/verify-dist.mjs --full --json > /tmp/verify.json
```

最低人工验证：

- [ ] `tar tzf` 每个 tarball 含 `bin/lc`、`lib/lc/node_modules/playwright`
- [ ] unzip Windows 包后含 `lc.exe`、`lib/lc`、`install.ps1`
- [ ] `dpkg-deb -c`（macOS 用 `scripts/verify-dist.mjs` 的内置 ar 解析）检查 deb 的
      `/usr/local/bin/lc`、`/usr/local/lib/lc`
- [ ] 在干净的 macOS 用户下安装 pkg，`which lc && lc version --json && lc doctor`
- [ ] `lc launch about:blank --headless --json` 退出码 0，JSON 可解析
- [ ] `lc uninstall --dry-run` 列出的路径与实际安装一致

## 4. 发布前质量门禁

- [ ] `npm test` 全绿（32 个测试文件）
- [ ] `npm pack --dry-run` 的文件列表只含预期文件，不夹带 `dist/`、`.cache/`、用户数据
- [ ] `npx --yes ./standard-chromium-local-1.3.0.tgz version --json` 正常
- [ ] 在 Apple Silicon 上用 Rosetta 跑一次 x64 产物：
      `arch -x86_64 ./dist/stage/darwin-x64/package/bin/lc version`
- [ ] Linux 产物在容器里 `lc doctor`
- [ ] 确认没有把 `dist/`、`.cache/` 提交进 git

## 5. 签名、公证

### macOS

构建时通过环境变量接入证书（不设置则 ad-hoc 签名，仅用于本地测试）：

```sh
export LC_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export LC_INSTALLER_IDENTITY="Developer ID Installer: Your Name (TEAMID)"
npm run build:dist -- --targets darwin-arm64,darwin-x64
```

构建脚本会对每个 SEA 二进制 `codesign --options runtime --timestamp`，并用
`pkgbuild --sign` / `productbuild --sign` 签安装包。之后：

```sh
xcrun notarytool submit dist/LocalChromium-1.3.0-darwin-arm64.pkg \
  --keychain-profile lc-notary --wait
xcrun stapler staple dist/LocalChromium-1.3.0-darwin-arm64.pkg
spctl -a -vv -t install dist/LocalChromium-1.3.0-darwin-arm64.pkg
```

tarball 里的 `bin/lc` 已由同一次构建签名；若改用别的证书，必须重新构建，
不要手工签完再重打包。`LC_CODESIGN_IDENTITY` 为空字符串时仍会走 ad-hoc。

### Windows

1.3.0 不签名。正式发布需要：

```powershell
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /a lc.exe
```

签名后重新打 zip；如需 MSI，用 WiX 单独制作，不要把 zip 改名成 msi。

### Linux

deb 未做 GPG 签名。发布到 apt 仓库前：

```sh
dpkg-sig --sign builder -k KEYID dist/lc_1.3.0_amd64.deb
```

或使用 `reprepro`/`aptly` 的仓库签名流程。

## 6. 打标签与上传

```sh
git status                              # 必须是干净的工作区
git tag -a v1.3.0 -m "Local Chromium 1.3.0"
git push origin feat/packaging
git push origin v1.3.0
gh release create v1.3.0 dist/LocalChromium-1.3.0-*.pkg dist/lc-1.3.0-*.tar.gz \
  dist/lc_1.3.0_*.deb dist/lc-1.3.0-win32-x64.zip dist/lc-1.3.0.cjs \
  dist/SHA256SUMS dist/manifest.json --title "Local Chromium 1.3.0" --notes-file CHANGELOG.md
```

用 GitHub Actions 时，artifacts 必须来自同一次 `build-dist`，不要手工合并不同机器的
输出；`SHA256SUMS` 与 `manifest.json` 必须和发布物同批上传。

## 7. npm 发布

```sh
npm test
npm pack --dry-run
npm publish --access public          # 根包名 standard-chromium-local
```

发布后验证：

```sh
npx standard-chromium-local@1.3.0 doctor
npx standard-chromium-local@1.3.0 launch about:blank --headless --json
```

Python 包（`local-chromium`）单独发布：

```sh
cd python && python -m build && python -m twine upload dist/*
```

## 8. 回滚

- npm：`npm deprecate standard-chromium-local@1.3.0 "reason"`，把 `latest` 指回 1.2.x。
- GitHub Release：保留旧 tag，不删除 1.2.x 产物；在 1.3.0 release notes 里说明回滚命令。
- 浏览器：固定 r1255 不随 lc 版本漂移；如需回退浏览器，安装旧 lc 后执行
  `lc install-browser --force`。

## 9. 已知缺口（发布时向用户如实说明）

- macOS/Windows 产物在 1.3.0 默认未签名；`.pkg` 只在 macOS 上构建。
- 无 Windows MSI、无自动更新、无遥测/崩溃上报。
- Linux 产物未在真实 arm64 机器上执行过（只构建 + manifest 标注）。
- 没有 CI 矩阵；上述步骤目前是手工清单。
- 浏览器下载依赖 `cdn.playwright.dev`，首次使用需要网络或离线复制缓存。
