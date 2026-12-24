# 发布与验收清单

更新日期：2026-12-21

> GitHub Release 的自动化构建、Tag、CHANGELOG 和 Secrets 配置见 [GitHub Release 发布指南](releasing.md)。本文件重点保留签名公证、干净环境和人工验收项。

## 发布前必须具备

- Apple Developer ID Application 证书和用于公证的 Apple ID/应用专用密码，或 App Store Connect API Key。
- Windows 代码签名证书及密码；没有证书时仍可构建，但 SmartScreen 信誉和安装警告需要单独评估。
- 确定正式应用更新的发布位置、更新源、仓库地址和责任人。当前仓库没有配置应用级自动更新源。
- 一个可公开访问的隐私政策 HTTPS 地址，以及 Chrome Web Store 开发者账号。
- 至少一台 Windows 11、一台 macOS Intel 和一台 macOS Apple Silicon 干净虚拟机。

## 构建与本机验证

```bash
npm run typecheck
npm test
npm run build

npm run fetch:yt-dlp -- --target mac-arm64
npm run fetch:yt-dlp -- --target mac-x64
npm run fetch:yt-dlp -- --target win-x64

npm run copy:ffmpeg
CSC_IDENTITY_AUTO_DISCOVERY=false \
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  npm run dist:mac --workspace @downloader/desktop -- --dir

npm run verify:cookie-vault
npm run verify:packaged
```

`verify:cookie-vault` 需要 Electron 访问当前用户的系统钥匙串；它只写入临时测试 Cookie，并在结束后删除。

## macOS 签名与公证

使用开发者证书构建，不要在正式发布时设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`。electron-builder 支持以下任一公证凭据组合：

- `APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`（推荐）。
- `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`。
- `APPLE_KEYCHAIN`、`APPLE_KEYCHAIN_PROFILE`。

发布后检查：

```bash
codesign --verify --deep --strict --verbose=2 "Universal Downloader.app"
spctl --assess --type execute --verbose "Universal Downloader.app"
xcrun stapler validate "Universal Downloader.app"
hdiutil verify "Universal Downloader-<version>-arm64.dmg"
```

分别验证 Apple Silicon 和 Intel 包；确认 `Contents/Resources/bin` 中只包含当前架构的 yt-dlp 和 FFmpeg。

## Windows 签名与安装

```bash
npm run dist:win --workspace @downloader/desktop
```

在 Windows 11 上分别验证 Chrome 和 Edge 的扩展加载、Native Messaging 唤醒、下载及卸载清理：

- 安装、启动、下载、打开文件和卸载。
- Chrome 和 Edge 当前用户的 Native Messaging 注册表项在卸载后均被删除。
- `%APPDATA%\\UniversalDownloader` 中的 Cookie、任务、令牌和设置被清理。
- 用户下载目录中的视频不被删除。
- 未安装 Python、FFmpeg、Homebrew 等依赖时，内置工具仍可运行。

## 应用级自动更新仍待实现

当前只完成 yt-dlp 下载内核的独立更新。GitHub Releases 已用于安装包、Chrome 扩展 zip、校验文件和版本日志的归档分发，但 Electron 应用本身尚未接入 `electron-updater` 应用内自动更新。

正式启用前需要：

1. 确定更新提供商、仓库/Bucket、灰度策略和签名要求。
2. 添加 `electron-updater` 与 `publish` 配置，不把令牌写入仓库。
3. 实现下载、校验、退出安装、失败回滚和用户提示。
4. 验证跨版本升级、中断下载、降级和不同平台更新包。

## 本机数据清理

先退出桌面应用，再运行：

```bash
"/Applications/Universal Downloader.app/Contents/MacOS/Universal Downloader" \
  --cleanup-local-data --confirm-cleanup
```

Windows 可执行文件同样支持这两个参数。该操作只删除已知的应用状态、配对信息和更新内核，不删除下载目录中的视频或其他未知文件。

## 商店与公开网站验收

- 按 `docs/chrome-web-store.md` 准备 Chrome Web Store 权限理由、隐私政策、截图和数据披露；Edge 加载项如需发布，还应单独完成 Partner Center 提交。
- 在真实登录态网站验证 Cookie 导入和扩展请求头；不要把真实 Cookie 或签名 URL 写入测试文档。
- 验证公开视频、`blob:` + MSE、HLS 独立音轨、AES-128、403/签名过期和网络中断。
- 检查日志、崩溃报告、诊断包和实施文档中不包含令牌、Cookie、Authorization 或完整签名 URL。
