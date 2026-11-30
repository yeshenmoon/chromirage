# 本地浏览器验证示例

这三个 JavaScript 源文件取自 macOS 1.1 发布包。并发示例同时打开三个浏览器并验证存储隔离，资料恢复示例会实际关闭再打开同一个临时资料目录。测试网页由程序在本地返回。

在已解压的 macOS 发布包中，进入“示例”目录运行以下命令。需要 Node.js 22.12 或更新版本。

```sh
node 并发检查.mjs
node 资料恢复检查.mjs
```

从源码运行时，示例沿用发布包的相对目录。先按 `macos/README.md` 构建启动器和浏览器，再在仓库根目录执行下面的命令。它会在临时目录组成同样的布局，安装仓库里的两个本地模块及其 Playwright 依赖。

```sh
stage=$(mktemp -d)
mkdir "$stage/examples"
cp examples/*.mjs "$stage/examples/"
ln -s "$PWD/macos/Local Chromium.app" "$stage/Local Chromium.app"
npm install --prefix "$stage/examples" --install-links --ignore-scripts --no-audit --no-fund \
  "$PWD/packages/standard-chromium-local" "$PWD/packages/cloakbrowser-compat"
node "$stage/examples/并发检查.mjs"
node "$stage/examples/资料恢复检查.mjs"
```
