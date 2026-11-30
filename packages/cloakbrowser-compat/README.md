# cloakbrowser 本地兼容入口

此包将 `launch`、`launchContext` 和 `launchPersistentContext` 转发至随附的 `standard-chromium-local`。将两个本地压缩包安装在同一个项目中，可继续使用 `import { launchContext } from "cloakbrowser"`。

```sh
npm install ./standard-chromium-local-1.1.0.tgz ./cloakbrowser-1.1.0-local.0.tgz
```

有旧版同名依赖的项目可先在独立项目目录中测试这两个安装包。普通浏览器选项和示例参见随附 SDK 的 README。
