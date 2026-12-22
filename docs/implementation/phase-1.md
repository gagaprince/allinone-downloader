# 第 1 阶段实施记录：桌面 MVP

记录日期：2026-12-21

## 本阶段落地内容

- 支持粘贴视频页面或媒体 URL，解析后展示标题、引擎和可用清晰度。
- 接入 `yt-dlp` 解析与下载，支持最佳画质、1080p 上限、720p 上限、MP4 兼容模式和仅音频策略。
- 通用下载支持 MP4、HLS 主/子播放列表、AES-128、独立音轨、请求头透传、分片重试和 FFmpeg 合并。
- 实现单并发任务队列、排队/解析中/下载中/合并中/完成/失败/取消状态、进度与速度展示。
- 支持取消、失败或取消后重试、应用重启后将中断任务标记为失败并允许重试。
- 任务历史和设置原子写入本地 JSON；输出目录必须经过授权，支持设置默认保存目录。
- 文件名清理覆盖中文、表情、路径穿越、Windows 保留名和超长名称；重名文件自动添加 `(2)` 等序号，不覆盖已有文件。
- 完成打开文件、在访达/资源管理器中显示的桌面接口。
- `yt-dlp` 显式接收内置 FFmpeg 路径，避免打包后因 `PATH` 中没有 FFmpeg 而无法合并。
- 内置工具改为按 `mac-arm64`、`mac-x64`、`win-x64` 等目标目录准备，打包时只复制当前目标平台的二进制，防止交叉打包混入错误平台文件。
- 固定 Electron 为 `45.8.2`，满足 `electron-builder` 的精确版本要求。

## 自动化验收

```text
npm run typecheck   通过：shared、desktop、extension
npm run build       通过：shared、desktop、extension，无构建警告
npm test            通过：9 个测试文件、18 个测试
```

本阶段新增或加强的真实验证：

- 两个同名中文任务依次完成，输出 `我的视频 完整版 第一集.mp4` 和 `我的视频 完整版 第一集 (2).mp4`，内容正确。
- 下载中取消后进入 `canceled`，终态更新前删除分片和临时目录，不留下正式媒体文件。
- 服务端持续返回 500 时任务失败；恢复服务后手动重试成功，最终文件字节正确。
- 模拟应用退出时仍处于 `downloading` 的历史任务，重启后标记为“上次退出时任务中断”，并可重新下载完成。
- `yt-dlp` 下载本地分离视频/音频 HLS，使用内置 FFmpeg 合并为 MKV/MP4，文件可被 FFmpeg 正常解码，且收到下载进度。
- HLS 仅音频产物可被 FFmpeg 正常解码。

## 公开网络验证

- `yt-dlp 2026.12.12` 成功解析公开测试地址 `https://www.w3school.com.cn/example/html5/mov_bbb.mp4`，读取到标题、时长和格式。
- 同一公开文件的实际下载发生读取超时，重试后仍未完成；因此不能将该次记录表述为公开站点下载成功。
- 真实的 `yt-dlp` 下载、音视频合并和解码已通过自建本地 HLS 完成；特定公开网站的兼容性仍需后续用目标站点复测。

## macOS 打包验收

已生成：

```text
apps/desktop/release/mac-arm64/Universal Downloader-0.1.0-arm64.dmg
```

- DMG 大小约 170 MB，`hdiutil verify` 校验通过。
- 解包应用的 `Contents/Resources/bin/` 包含 `yt-dlp` 和 `ffmpeg`，均具有可执行权限。
- 打包内工具版本：`yt-dlp 2026.12.12`、FFmpeg 6.0。
- 新增 `npm run verify:packaged`：启动生产包、等待本机服务、创建真实 MP4 下载任务并校验文件内容；最近一次结果为 `passed`。
- 打包冒烟测试使用独立的临时用户数据目录和保存目录，没有写入真实“下载”目录。
- 当前 DMG 使用临时无签名配置构建，未完成 Developer ID 签名和公证。

## 开发环境准备命令

```bash
npm run fetch:yt-dlp
npm run copy:ffmpeg
npm run dist:mac --workspace @downloader/desktop
npm run verify:packaged
```

交叉准备其他平台工具时可指定目标，并为 FFmpeg 提供对应平台的二进制来源：

```bash
node scripts/fetch-yt-dlp.mjs --target win-x64
node scripts/copy-ffmpeg.mjs --target win-x64 --source /path/to/ffmpeg.exe
```

## 尚未覆盖与限制

- 未构建或运行 Windows 安装包，未验证 Windows Native Messaging 注册表、路径和取消进程行为。
- 未构建或运行 macOS Intel 包；当前已验证产物仅为 Apple Silicon `arm64`。
- 未在没有 Python、Homebrew、FFmpeg 的干净虚拟机中安装和运行。
- 未完成 macOS 签名、公证、应用图标和自动更新。
- “打开文件”和“在文件夹中显示”的接口已接通，但尚未逐项进行人工 UI 点击验收。
- 队列持久化采用本地 JSON 和单并发，不是 SQLite；当前规模满足个人本机 MVP。

## 阶段结论

第 1 阶段的桌面 MVP 功能在 macOS 开发环境完成，核心下载、合并、队列异常恢复和生产包冒烟验收通过，可以进入第 2 阶段扩展联动。Windows、Intel、干净系统及正式签名发布仍是第 3 阶段前必须补齐的发布验收项。
