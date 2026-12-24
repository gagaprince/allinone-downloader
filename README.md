# 当搂德

当搂德是本地桌面视频/直播下载工具 + Chrome / Edge / Ego Lite 浏览器扩展。浏览器负责发现网页和媒体请求，桌面端负责解析、下载、合并、保存、直播监控录制和文件管理。

> 仅用于下载你有权访问和保存的内容。项目不绕过 DRM、付费墙、私有授权或网站访问控制。

## 功能概览

- 支持 `yt-dlp` 页面解析，以及 MP4、HLS/m3u8 通用下载。
- 支持最佳画质、1080p / 720p 上限、MP4 兼容版和仅音频。
- 支持音视频分离流合并、HLS 多码率、独立音轨、AES-128 和可选字幕。
- 支持播放列表前 100 项展开、批量入队、暂停、继续、重试和取消。
- 任务页提供全部、下载中、已暂停、已完成和失败分类。
- 任务详情展示原始页面、资源地址、保存目录、解析引擎和脱敏错误详情。
- 删除任务时可二次选择是否同时删除文件，支持单条和批量删除。
- 默认下载目录与任务级目录分离；扩展发送的任务使用默认目录。
- 手动新建任务和添加直播监控时，分别默认使用上次成功创建时选择的目录，并在重启后保留。
- 文件管理支持多选已完成文件，并批量移动到其他已授权目录。
- Cookie 经 Electron 系统安全存储加密；任务记录不保存 Cookie 和 Authorization。
- 支持本机 HTTP/HTTPS 代理和 yt-dlp 内核独立更新。
- 侧边栏分为“视频下载器”和“直播下载器”两个可折叠分类。
- 直播下载实验性支持抖音、快手、小红书和哔哩哔哩，可粘贴分享口令、短链或主播房间页，定时检测开播并自动/手动录制；监控和历史支持平台、状态与关键字筛选，监控模式和 MP4/TS 偏好可随时修改，历史支持批量删除及可选同步删除文件。

## 文档导航

| 文档 | 适合读者 | 内容 |
| --- | --- | --- |
| [使用文档](docs/user-guide.md) | 使用者、测试人员 | 安装扩展、发送下载、目录与文件管理、登录态、常见失败处理 |
| [GitHub Release 发布指南](docs/releasing.md) | 发布人员 | 版本号、CHANGELOG、Tag、Actions 多平台构建、扩展 zip 和签名 Secrets |
| [技术文档](docs/technical-architecture.md) | 开发者、维护者 | 架构、任务流程、协议、存储、安全、构建测试和发布 |
| [直播技术方案与首版实现](docs/design/live-recording-architecture.md) | 开发者、维护者 | 直播平台插件、监听调度、录制状态机、持久化和实施计划 |
| [技术方案与实施计划](docs/technical-plan.md) | 项目维护者 | 早期方案、阶段规划和验收清单；部分早期选型已被实现替代 |
| [第四阶段实施记录](docs/implementation/phase-4.md) | 测试人员、维护者 | 最近功能的逐批改动、真实验证结果和待验收项 |
| [发布检查清单](docs/release-checklist.md) | 发布人员 | 打包、签名、公证、Windows 卸载和发布前验收 |
| [Chrome Web Store 说明](docs/chrome-web-store.md) | 发布人员 | 扩展权限理由、数据使用披露和商店提交检查 |
| [隐私政策](docs/privacy-policy.md) | 使用者、发布人员 | 本机数据处理、网络通信、保存与删除规则 |

## 从源码运行

已在 macOS、Node.js `22.16.0`、npm `10.9.2` 下验证。建议使用 Node.js 22 或更新的 LTS 版本。

```bash
npm ci
npm run fetch:yt-dlp
npm run dev
```

开发环境可以使用 `ffmpeg-static` 提供的 FFmpeg。若需要验证打包后的内置 FFmpeg，再执行：

```bash
npm run copy:ffmpeg --workspace @downloader/desktop
```

首次启动桌面端时，会自动写入 Chrome 和 Edge 的 Native Messaging 开发配对清单。移动仓库目录后，重新启动一次桌面端即可重新生成启动器路径。

## 安装浏览器扩展

先构建扩展：

```bash
npm run build --workspace @downloader/extension
```

然后打开浏览器的扩展管理页：

- Chrome：`chrome://extensions`
- Edge：`edge://extensions`
- Ego Lite：`chrome://extensions`

开启“开发者模式”，选择“加载已解压的扩展程序”，加载：

```text
apps/extension/dist
```

开发包使用 manifest 中固定的公钥，扩展 ID 为：

```text
gimobkpapdibobcgpmnofhkiampodplg
```

修改扩展代码后，需要重新构建，并在扩展管理页点击“重新加载”。

## 常用开发命令

```bash
npm run typecheck   # 构建 shared 并检查所有工作区
npm test            # Vitest 全量测试
npm run build       # 构建 shared、desktop 和 extension
npm run package:extension # 构建并打包 Chrome/Edge 扩展 zip
```

完整测试当前为 22 个测试文件、111 项测试。部分集成测试会启动临时本地 HTTP 服务，因此在禁止监听 `127.0.0.1` 的受限环境中需要允许本地网络监听。

## 当前边界

- 不支持 DRM、复杂私有协议或绕过账号/地区访问控制。
- 直播下载已实验性接入抖音、快手、小红书和哔哩哔哩。抖音、小红书、快手短链和哔哩哔哩已完成真实直播解析与短时录制验证：快手 `v.kuaishou.com` 分享短链会改用移动 H5 页面解析 `window.INIT_STATE`，B 站验证了公开房间状态、主播/标题、FLV/HLS 候选和 5 秒 TS 落盘；快手桌面稳定主播页在无 Cookie 时仍可能触发“请求过快”，可导入 Cookie 或使用分享短链。Cookie/风控、一次性短链和长时间录制仍需逐项验收。
- 任务队列当前串行执行，最多保留 200 条任务记录。
- 跨应用重启的大文件断点续传尚未完整验收；异常中断的任务可在界面中重试。
- 文件管理只覆盖仍保留任务记录的已完成下载文件，不会扫描或整理整个下载目录。
- Windows、真实 Edge、签名公证、干净虚拟机和正式商店发布仍需按发布清单验收。
- Electron 应用自身的自动更新尚未接入；当前仅支持 yt-dlp 内核更新。

## 许可证与第三方依赖

仓库尚未添加统一的开源许可证。正式公开分发前，请确认项目代码授权，并审查 `yt-dlp`、FFmpeg、Electron 及其他依赖的许可证和分发要求。
