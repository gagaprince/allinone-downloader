# 万能下载器技术文档

更新日期：2026-12-22  
对应版本：仓库初始版本 `0.1.0`  
当前验证：17 个测试文件、60 项测试通过

## 1. 系统定位

万能下载器由三个本地部分组成：

1. **Chromium 扩展**：发现页面、视频元素和媒体请求，在用户主动操作后提交任务。
2. **Electron 桌面端**：提供任务界面、本机 API、下载队列、媒体处理、目录授权和 Cookie 管理。
3. **外部下载工具**：yt-dlp 负责复杂页面解析和下载，FFmpeg 负责音视频合并、转封装和字幕处理；开发环境还可使用 `ffmpeg-static`。

系统不依赖云端账号、远程任务服务器或开发者数据收集。桌面端直接访问用户提交的页面、媒体 CDN、HLS 密钥和音轨地址。

## 2. 技术栈与目录

- Node.js 22+ / npm workspaces。
- Electron + React + TypeScript + electron-vite。
- Chrome Manifest V3 + TypeScript。
- `ws` 用于任务事件 WebSocket。
- Undici 用于 HTTP 请求和代理。
- Vitest 用于单元、集成和本地 HTTP 测试。

```text
apps/
  desktop/
    src/main/              Electron 主进程、任务、下载器、IPC、本机 API
    src/preload/           contextBridge 暴露的受限桌面 API
    src/renderer/          React 任务工作台
    electron-builder.yml   打包配置
  extension/
    src/                   扩展后台、弹窗和媒体识别
    public/                manifest、HTML、CSS
    scripts/build.mjs      扩展构建脚本
packages/
  shared/                  类型、常量、URL/文件名/请求头校验
resources/bin/             平台相关 yt-dlp / FFmpeg，不提交二进制
scripts/                   内核下载、开发配对和验证脚本
docs/                      使用、架构、发布和实施记录
```

`@downloader/shared` 先由 `tsc` 构建，desktop、extension 和测试通过源码或包引用共享协议。

## 3. 进程与运行时结构

```text
Chromium 扩展
  ├─ popup：候选选择、授权、画质、Cookie 导入
  └─ service worker：标签页状态、webRequest、debugger、Native Messaging
          │
          │ ① Native Messaging：PAIR，获取端口和令牌
          │ ② HTTP / WebSocket：127.0.0.1 + Bearer token
          ▼
Electron 主进程
  ├─ LocalApiServer        扩展 HTTP API、任务事件广播
  ├─ IPC handlers          渲染进程能力和系统目录对话框
  ├─ TaskManager           校验、持久化、串行队列、取消/暂停/重试
  ├─ SettingsStore         默认目录、目录授权、画质和代理
  ├─ CookieVault           safeStorage 加密和按域匹配
  └─ downloader/
       ├─ ytdlp.ts         yt-dlp 解析、播放列表和下载
       ├─ hls.ts           HLS 解析、并发分片、音轨/字幕
       ├─ http.ts          HTTP 下载、重试、Range、超时和代理
       ├─ ffmpeg.ts        合并、转封装、音频提取
       └─ yt-dlp-updater.ts GitHub 发布检查与替换
          │
          ▼
React Renderer（contextIsolation，无 NodeIntegration）
```

主进程持有全部任务状态和文件能力。渲染进程不直接访问 Node.js，只通过 preload 暴露的 `window.downloader` 调用白名单 IPC。

## 4. 任务模型与生命周期

### 4.1 状态

```text
queued → resolving → downloading → merging → completed
              │             │
              └─────────────┴→ failed
                            ├→ paused
                            └→ canceled
```

状态定义以 `packages/shared/src/index.ts` 为准：

- `queued`
- `resolving`
- `downloading`
- `merging`
- `completed`
- `failed`
- `canceled`
- `paused`

`queued`、`resolving`、`downloading`、`merging` 会被任务页归入“下载中”。当前 `maxConcurrentDownloads` 固定为 `1`，`TaskManager.pump()` 串行取任务。

### 4.2 创建与队列约束

`TaskManager.createMany()` 在插入前校验整批输入：

- 页面和媒体 URL 必须是 HTTP(S)。
- 播放列表序号为 1–10000 的整数。
- 每批最多 100 项。
- 任务记录最多保留 200 条，超出后淘汰最旧记录。
- 输出目录必须是默认目录或已通过目录选择器授权的目录。
- 若页面与媒体地址不同且没有 Referer，自动把原始页面作为 Referer。
- Cookie、Authorization 可在本次下载内存中使用，但持久化和返回给 UI 前会被移除。

扩展发送的 `CreateTaskInput` 不包含 `outputDirectory`，因此使用 `SettingsStore.outputDirectory`。手动新建任务可传入经系统对话框授权的任务级目录。

### 4.3 引擎选择

```text
mediaType = hls / mp4
  → 内置 HLS / MP4 下载器

mediaType = unknown 且存在 mediaUrl
  → HEAD / 小范围 Range 探测
      → 识别为 hls / mp4：内置下载器
      → 否则：yt-dlp，页面仍使用 sourcePageUrl

mediaType = page，或没有 mediaUrl
  → yt-dlp 解析 sourcePageUrl
```

YouTube 等 `preferPageResolver()` 命中的候选，扩展会把 `mediaType` 作为 `page` 提交，同时保留 `mediaUrl` 用于任务展示。这样实际下载走整页 yt-dlp，而不是误把分离的音视频流当作完整 MP4。

任务开始执行后，`engine` 字段记录实际路径：`generic` 或 `yt-dlp`。

### 4.4 暂停、取消、重试与退出

- 暂停通过 `AbortController` 中止当前网络活动或子进程，并记录暂停意图。
- 取消会中止任务并清理对应 `.downloader/<taskId>` 工作目录。
- 重试只接受 failed、canceled、paused；会清除旧错误、技术详情、文件路径和引擎记录后重新排队。
- 应用退出会中止活动下载；异常退出后仍为活动状态或 queued 的记录，在下次 `initialize()` 时标记为 failed，提示可重试。
- 跨重启的大文件续传尚未作为完整能力验收；不能假定所有站点和协议都支持断点续传。

## 5. 下载实现

### 5.1 通用 HTTP

`downloader/http.ts` 提供：

- 可配置超时、有限重试和 AbortSignal 合并。
- Range 续传与已存在部分文件处理。
- 流式写入和下载字节回调。
- Undici `ProxyAgent` 代理。
- HTTP 状态、磁盘、DNS、连接超时等具体错误转换。
- URL 查询参数脱敏后再进入错误文本。

### 5.2 HLS

`downloader/hls.ts` 支持：

- Master / Media Playlist、相对 URL 和重定向后的 base URL。
- 多码率选择、独立音频轨、字幕轨和 fMP4 MAP 初始化分片。
- AES-128 密钥获取与解密；不处理需要 DRM 模块的加密。
- 默认 4 个、最多 8 个并发分片请求。
- 并发预取，但严格按播放列表顺序写入，避免片段乱序。
- 已完成分片复用和失败后的有限恢复。
- 分片完成数、字节数和速度进度。

异常加密标签、私有授权失败、网络超时会转换为可操作的错误信息。合并由 `ffmpeg.ts` 完成。

### 5.3 yt-dlp

- 通过 `spawn` 执行，不使用 shell 拼接用户输入。
- 传递 `--js-runtimes node:<electron>`、socket 超时、重试、代理和 FFmpeg 路径。
- 支持画质选择、播放列表条目、字幕、Cookie 临时文件和进度输出。
- Cookie 临时文件以 `0600` 写入任务工作目录或系统临时目录，结束后删除。
- `YtDlpExecutionError` 同时保存用户友好原因和脱敏后的关键 stderr/stdout 行。
- `executionDetail()` 只保留 ERROR、WARNING、HTTP、Sign in、Private 等相关行，最多约 2400 字符。

### 5.4 字幕与输出

- yt-dlp 会请求中文、英文及自动字幕，并在可行时转换、嵌入；没有字幕不阻塞视频。
- 通用 HLS 支持已识别的中文/英文字幕轨；未解析的任意字幕轨不在保证范围内。
- 文件名经过 `sanitizeFileName()` 处理，最终通过 `uniqueFilePath()` 避免覆盖。
- 允许的最终扩展名限定为 MP4、MKV、WebM、MOV、M4A、MP3、Opus、FLV；无法识别时使用 `.mp4`。

## 6. 扩展设计

### 6.1 候选发现

扩展按标签页维护 `TabObservation`，候选按 `candidateIdentity` 去重，最多 50 条。来源包括：

1. 弹窗打开后读取 `<video>` 的 `currentSrc` / `src`。
2. 读取 `performance` 资源记录中的媒体和播放列表 URL。
3. `chrome.webRequest` 观察到的 HLS、MP4、WebM、音频及可疑媒体响应。
4. 用户主动触发的 `chrome.debugger` Network 域事件。

候选排序优先 HLS 和 MP4，并过滤 PWA `manifest.json`、普通分片和明显无关的清单请求。请求头中的 Referer、Origin、User-Agent、Cookie 等会随候选保存，用于桌面端下载；发送任务时仍受共享请求头白名单和 CRLF 校验约束。

### 6.2 权限模型

Manifest 默认只申请本机回环主机权限；`*://*/*` 是可选主机权限，由用户在弹窗中主动选择：

- **一次允许所有网站**：调用 `chrome.permissions.request({ origins: ['*://*/*'] })`。成功后后台设置 `allSitesEnabled`，新标签页的 observation 默认启用，并监听 `permissions.onAdded/onRemoved`。
- **仅允许当前网站**：只请求当前 origin，并对当前 tab 调用 `ENABLE_TAB`。
- 若当前 origin 已授权但 tab 尚未启用，popup 初始化/刷新时会自动发送 `ENABLE_TAB`，避免重复显示授权卡片。
- `cookies` 是独立可选权限，只有点击“导入当前网站”才请求。
- `debugger` 仅在深度扫描时附加当前 tab，30 秒后自动分离。

### 6.3 配对与任务提交

1. 扩展通过 Native Messaging 发送 `PAIR`，校验协议版本和固定扩展 origin。
2. Native host 从应用数据目录读取令牌；桌面端未运行时尝试唤醒，最多等待约 20 秒。
3. 扩展把 port、protocol version 和 token 保存到 `chrome.storage.local`。
4. HTTP 请求携带 `Authorization: Bearer <token>`、`Origin: chrome-extension://<固定ID>` 或 `X-Extension-Id`。
5. 发送任务使用 `POST /api/tasks`，不指定输出目录。

## 7. 本机持久化

### 7.1 数据目录

默认由 `getUserDataDirectory()` 确定：

| 平台 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/UniversalDownloader` |
| Windows | `%APPDATA%\UniversalDownloader` |
| Linux 开发环境 | `$XDG_CONFIG_HOME/UniversalDownloader` 或 `~/.config/UniversalDownloader` |

`DOWNLOADER_HOME` 可覆盖该目录，主要用于开发、测试和隔离验证。

### 7.2 文件

| 文件 / 目录 | 内容 |
| --- | --- |
| `settings.json` | 默认目录、授权目录、画质、并发设置和代理 |
| `tasks.json` | 任务记录、公开请求头、进度、错误详情和文件位置 |
| `auth.json` | 32 字节随机本机 API 令牌的十六进制表示 |
| `connection.json` | 当前端口、PID 和启动时间；退出时按端口/PID 删除 |
| `cookies.enc` | Electron safeStorage 加密后的 Netscape Cookie 内容 |
| `bin/yt-dlp` 或 `yt-dlp.exe` | 用户通过应用更新的下载内核 |
| `native-host.sh` / `.cmd` | 开发环境 Native Messaging 启动器 |

JSON 使用临时文件加重命名的原子写入，敏感文件和目录尽量设置 `0600` / `0700`；Windows 依赖 ACL。当前任务和设置使用 JSON，而不是早期技术方案中设想的 SQLite。

### 7.3 目录授权与文件移动

`SettingsStore.resolveOutputDirectory()` 要求绝对路径位于默认目录或任一已授权目录内，并做路径规范化，防止 `..` 逃逸。通过系统对话框选择 `default`、`task`、`move` 三种用途：

- `default`：更新默认输出目录。
- `task`：只增加授权，不改变默认目录。
- `move`：只增加授权，作为移动目标。

`TaskManager.moveCompletedFiles(ids, destination)` 的流程：

1. 校验非空、最多 200 项、目标目录字符串有效且已授权。
2. 逐项确认任务 completed、存在 `filePath`、文件父目录等于任务 `outputDirectory`、当前是普通文件。
3. 全部预检通过后才创建目标目录并开始移动。
4. 跨文件系统时复制后删除源文件；同目录视为已完成。
5. 重名使用 `uniqueFilePath()` 加序号。
6. 每个成功项立即更新任务路径、输出目录和 `updatedAt`，最后统一持久化并广播。
7. 单项文件系统失败进入 `failures`，已成功项不回滚。

因此预检错误不会产生部分移动，但运行期逐文件错误可能产生部分成功，UI 必须展示失败列表。

## 8. IPC 与本机 HTTP 协议

### 8.1 渲染进程 IPC

主要通道：

```text
app:snapshot
media:preview / media:preview-playlist
task:create / task:create-batch
task:pause / task:resume / task:cancel / task:retry
task:delete / task:clear-completed
task:open / task:show-in-folder
files:list / files:move
directory:choose
settings:update
cookies:import
ytdlp:check-update / ytdlp:update
native:install
```

preload 将这些通道封装为 `window.downloader`，并暴露任务更新和 Cookie 更新事件订阅。

### 8.2 扩展 HTTP API

服务只监听 `127.0.0.1` 的随机端口。除 Native health 的特殊本机头外，所有接口都要求可信扩展来源和有效 Bearer token。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/health` | 协议和健康检查；Native client 可使用 `X-Native-Client: 1` |
| `GET /api/tasks` | 获取脱敏任务列表 |
| `GET /api/tasks/:id` | 获取单个任务 |
| `POST /api/tasks` | 创建单个任务 |
| `POST /api/tasks/batch` | 创建批量任务，body 为 `{ "tasks": [...] }` |
| `POST /api/tasks/:id/pause` | 暂停 |
| `POST /api/tasks/:id/resume` | 继续 |
| `POST /api/tasks/:id/cancel` | 取消 |
| `POST /api/tasks/:id/retry` | 重试 |
| `POST /api/playlist/preview` | 只读展开播放列表 |
| `POST /api/cookies/import` | 合并当前网站 Cookie，body 为 `{ "content": "..." }` |

JSON 请求体上限为 256 KB，必须使用 `application/json`。预览单个媒体的 `media:preview` 目前只通过桌面 IPC 提供，不属于扩展 HTTP API。

WebSocket 连接在 HTTP Upgrade 阶段校验 Host、扩展 Origin 和 `Sec-WebSocket-Protocol` 中的令牌；任务更新消息为 `{ type: 'task-updated', task }`。

## 9. 安全与隐私设计

- **最小监听面**：只绑定回环地址，不监听局域网。
- **Host 校验**：拒绝非当前 `127.0.0.1:<port>` 的 Host，降低 DNS rebinding 风险。
- **来源校验**：HTTP CORS 只允许固定扩展 origin；WebSocket 同样校验。
- **随机令牌**：32 字节随机数，使用 `timingSafeEqual` 比较。
- **Native Messaging 白名单**：清单只声明固定扩展 ID 对应的 origin；携带 origin 参数启动时，native host 也要求其与固定扩展 origin 完全一致。
- **渲染进程隔离**：`contextIsolation: true`、`nodeIntegration: false`，禁止任意窗口导航和 `window.open`；打包版本设置 CSP。
- **URL 与请求头校验**：仅 HTTP(S)，只允许白名单请求头，拒绝 CRLF、NUL 和超长值。
- **Cookie 保护**：safeStorage 加密、临时 Cookie 文件限制权限、任务持久化前剥离 Cookie/Authorization。
- **目录保护**：目录授权、路径规范化、删除和移动前校验文件归属。
- **错误脱敏**：技术详情中的 HTTP URL 只保留 origin 和 path，移除 query；Cookie/Authorization 行被遮蔽。
- **无远程分析**：不向开发者服务器上传浏览历史、任务或 Cookie；yt-dlp 更新访问 GitHub，网站下载请求直接发往目标站点。

任务 UI 按产品需求完整展示原始页面和资源 URL。这意味着本地查看者可以看到临时签名；分享截图、日志或诊断文件时仍需人工脱敏。

## 10. 开发、测试与构建

### 10.1 环境

已验证：

```text
Node.js 22.16.0
npm 10.9.2
macOS（Apple Silicon 开发环境）
```

建议使用 Node.js 22+。Windows 还需要能够运行 Electron 和 NSIS 构建的标准环境。

### 10.2 初始化与运行

```bash
npm ci
npm run fetch:yt-dlp
npm run dev
```

需要验证内置 FFmpeg 或准备打包时：

```bash
npm run copy:ffmpeg --workspace @downloader/desktop
```

开发环境的 `findFfmpeg()` 也会尝试从 `ffmpeg-static` 查找二进制。可通过 `DOWNLOADER_YT_DLP_PATH`、`DOWNLOADER_FFMPEG_PATH` 或 `DOWNLOADER_BIN_DIR` 覆盖组件位置。

### 10.3 质量检查

```bash
npm run typecheck
npm test
npm run build
```

测试覆盖：

- URL、文件名、请求头和共享类型校验。
- Cookie 解析、域/路径匹配、敏感头剥离和加密存储。
- HTTP 重试、HLS 播放列表、AES-128、并发顺序和 FFmpeg 集成。
- yt-dlp 参数、播放列表和真实测试视频集成。
- 任务队列、暂停续传、失败重试、删除和文件批量移动。
- 目录授权、Native manifest、代理和本地 API 安全。
- 扩展媒体识别、过滤和排序。

`yt-dlp.integration.test.ts` 会下载测试媒体，耗时较长。受限沙箱若禁止 `listen(127.0.0.1)`，本地 HTTP 测试会出现 `EPERM`，需要允许本地监听，而不是把它误判为业务断言失败。

### 10.4 环境变量

| 变量 | 作用 |
| --- | --- |
| `DOWNLOADER_HOME` | 覆盖应用数据目录 |
| `DOWNLOADER_PROXY` | 初始化时代理优先配置；之后以设置文件/UI 为准 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 未设置 `DOWNLOADER_PROXY` 时作为默认代理来源 |
| `DOWNLOADER_BIN_DIR` | 指定下载内核目录 |
| `DOWNLOADER_YT_DLP_PATH` | 指定 yt-dlp 可执行文件 |
| `DOWNLOADER_FFMPEG_PATH` | 指定 FFmpeg 可执行文件 |
| `DOWNLOADER_DEBUG_YTDLP=1` | 输出脱敏后的 yt-dlp 调试信息 |
| `DOWNLOADER_ELECTRON_PATH` | Native host 唤醒桌面端时使用的 Electron 路径 |
| `DOWNLOADER_APP_PATH` | Native host 唤醒桌面端时传入的应用路径 |

## 11. 打包与 Native Messaging

构建桌面安装包：

```bash
npm run fetch:yt-dlp -- --target mac-arm64
npm run copy:ffmpeg --workspace @downloader/desktop -- --target mac-arm64
npm run dist:mac --workspace @downloader/desktop
```

Windows 交叉打包前需要准备 `win-x64` 的 yt-dlp 和 FFmpeg：

```bash
npm run fetch:yt-dlp -- --target win-x64
npm run copy:ffmpeg --workspace @downloader/desktop -- \
  --target win-x64 --source /path/to/ffmpeg.exe
npm run dist:win --workspace @downloader/desktop
```

`electron-builder.yml` 将 `resources/bin/${os}-${arch}` 复制到应用资源目录。发布前必须确认目标架构的两个二进制都存在，不能把宿主架构工具误装进其他平台包。

Native manifest 名称为 `com.universaldownloader.host.json`：

- macOS Chrome：`~/Library/Application Support/Google/Chrome/NativeMessagingHosts`
- macOS Edge：`~/Library/Application Support/Microsoft Edge/NativeMessagingHosts`
- Windows：写入当前用户对应的 Chrome / Edge `NativeMessagingHosts` 注册表项。

允许的扩展 origin 由 `EXTENSION_ID` 固定。若 Edge 商店分配不同扩展 ID，必须同时加入第二个 origin，否则商店版 Edge 无法通过 Native Messaging 配对。

## 12. 已知限制与后续工作

- 不支持 DRM、直播录制、复杂私有流媒体协议或绕过访问控制。
- 队列串行，暂无 UI 调整并发数。
- 任务记录最多 200 条；暂无独立数据库和全文搜索。
- 跨重启断点续传、更多站点的 HLS/MSE 场景仍需真实网站验收。
- 文件管理只覆盖有关联任务记录的已完成文件。
- Windows、真实 Edge、干净虚拟机、Apple/Windows 签名公证尚未完整验收。
- Electron 应用自动更新尚未接入；yt-dlp 更新已实现。
- 商店截图、隐私政策正式托管、商店审核和统一开源许可证仍待发布前完成。

阶段改动和真实验证记录见 `docs/implementation/phase-4.md`。发布操作以 `docs/release-checklist.md` 为准。
