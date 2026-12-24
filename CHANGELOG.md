# 更新日志

本项目遵循语义化版本号。GitHub Release 说明从本文件对应版本的章节自动提取。

## [Unreleased]

## [0.2.2] - 2026-12-24

### 变更

- 桌面应用与浏览器扩展中文品牌名统一为“当搂德”，窗口标题、扩展名称、弹窗和提示文案同步更新。
- 启用全新下载与直播主题图标，覆盖 macOS `.icns`、Windows `.ico`、应用内品牌标识和浏览器扩展图标。
- 桌面安装包文件名改用 `DangLouDe-*`，扩展 zip 改用 `dangloude-extension-*`；内部 `appId`、Native Messaging ID 和 `UniversalDownloader` 本地数据目录保持不变，旧配置、Cookie 和任务记录可继续使用。
- macOS 应用包名称改为“当搂德.app”，包内可执行文件名为 `DangLouDe`；升级后如启动台同时保留旧图标，可手动删除旧的 `Universal Downloader.app`。

## [0.2.1] - 2026-12-24

### 修复

- 修复未配置 Apple 签名证书时 GitHub Release 的 macOS 应用未完成 bundle 签名，导致 Apple Silicon 安装后提示“已损坏”的问题；流水线现在会执行 ad-hoc 签名，并在上传资产前校验代码签名。
- 补充 macOS “已损坏”提示的临时修复命令、Gatekeeper 限制和 Developer ID 签名公证配置说明。

### 安装说明

- 当前版本在未配置 Apple Developer ID 证书时使用 ad-hoc 签名，可通过完整性校验，但尚未经过 Apple 公证。
- 如果 macOS 仍提示“已损坏”，请将应用拖入“应用程序”后，在终端执行：

```bash
xattr -cr "/Applications/Universal Downloader.app"
```

## [0.2.0] - 2026-12-24

### 新增

- 新增直播下载器，与原有视频下载器通过侧边栏二级分类区分。
- 支持抖音、快手、小红书和哔哩哔哩直播监控、立即检测、仅监控和监控并录制模式。
- 支持粘贴平台分享口令、短链、主播主页或直播间地址，并自动清洗分享文案中的多余字符。
- 直播监控支持按平台、状态和关键字筛选搜索。
- 直播录制历史支持平台和关键字筛选、批量选择删除，删除时可选择同时删除本地文件或仅删除记录。
- 新增直播任务和普通下载任务时，默认使用上一次成功选择的保存目录。
- 新增哔哩哔哩直播间号、`b23.tv` 短链、主播信息和 FLV/HLS 流解析。
- 新增快手移动端 H5 `window.INIT_STATE` 数据解析，支持 `v.kuaishou.com` 分享短链和 `chenzhongtech.com` 直播页。

### 变更

- 直播录制分段默认时长从 30 分钟调整为 1 小时；旧配置中的 1800 秒默认值会迁移为 3600 秒。
- GitHub Release 流水线支持 macOS Apple Silicon、macOS Intel、Windows x64 安装包和 Chrome 插件 zip。

### 修复

- 修复快手分享链接混入中文文案、百分号编码空格后无法解析的问题。
- 修复哔哩哔哩主播资料中的 `official_verify` 字段被通用风控正则误判的问题。

## [0.1.0] - 2026-12-22

### 新增

- 首个桌面下载器版本，支持通用 MP4、HLS/m3u8 和 `yt-dlp` 页面解析。
- 提供 Chrome / Edge 扩展，用于发现网页媒体请求并发送到桌面端。
- 支持任务队列、下载历史、文件管理、Cookie 安全存储、代理和内置媒体工具。
