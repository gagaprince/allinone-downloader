# 第 0 阶段实施记录：技术验证

记录日期：2026-12-21

## 本阶段落地内容

- 建立 npm workspaces 工程：`packages/shared`、`apps/desktop`、`apps/extension`。
- 完成桌面端最小原型：本地链接解析入口、任务状态展示、保存目录选择、本机 API 与 WebSocket、任务持久化。
- 完成扩展最小原型：当前页面与 `<video>` 读取、按标签页授权的 `webRequest` 嗅探、媒体候选去重、Native Messaging 配对和发送任务。
- 接通通用媒体下载链路：HTTP 请求头透传、MP4 下载、HLS 主/子播放列表解析、AES-128 分片解密、独立音轨下载及 FFmpeg 合并。
- 准备随应用使用的 `resources/bin/yt-dlp` 和 `resources/bin/ffmpeg`，并提供下载/复制、Native Messaging 注册及验证脚本。
- 固定扩展 ID 为 `gimobkpapdibobcgpmnofhkiampodplg`，Native Messaging 白名单仅允许该扩展来源。

## 四项风险验证结果

| 验证项 | 结果 | 具体证据 |
| --- | --- | --- |
| Chrome Native Messaging | 开发环境通过 | stdio 握手返回有效本机端口和随机令牌；真实 Chrome for Testing 成功调用 `PAIR` 并创建任务。 |
| 捕获页面 m3u8 / MP4 | 自建测试页通过 | 一次端到端运行发现 4 个候选，类型包含 `hls` 与 `mp4`；HLS 候选由被动 `webRequest` 捕获。 |
| 携带原始请求头下载 | 集成测试通过 | 测试服务校验 `Referer`、`Cookie` 和 `User-Agent`；缺失或错误请求头返回 403，携带正确请求头后完成 AES-128 视频和独立 AAC 音轨下载。 |
| 内置 yt-dlp / FFmpeg | macOS 本机通过 | `yt-dlp 2026.12.12`、FFmpeg 6.0 可执行；在 `PATH=/usr/bin:/bin` 且清空开发环境变量后仍可输出版本信息。 |

## 已执行验证

```text
npm run typecheck   通过：shared、desktop、extension
npm run build       通过：shared、desktop、extension，无构建警告
npm test            通过：7 个测试文件、13 个测试
```

测试覆盖：

- URL、清晰度和跨平台文件名处理。
- HLS 清晰度、相对地址、音轨解析。
- HTTP 请求头、403 不重试。
- AES-128 HLS、独立 AAC 音轨、FFmpeg 合并及合并后解码。
- 本机 API 对恶意 Origin、缺失令牌和非法 Host 的拒绝。
- Native Messaging 清单白名单与保存目录授权。

真实 Chrome 端到端结果（最近一次）：

```json
{
  "result": "passed",
  "nativeMessaging": true,
  "candidates": 4,
  "candidateTypes": ["hls", "mp4"],
  "selectedType": "mp4",
  "status": "completed",
  "bytes": 303756
}
```

该次任务 ID 为 `b2e9ebc2-9d24-4467-ba13-aa0c0f0c6355`，下载文件位于 `/tmp/downloader-e2e-downloads/`。验证过程未在文档中记录连接令牌或 Cookie。

## 本阶段修正

- 扩展不再为未启用嗅探的标签页暂存全部请求头，仅处理已授权标签页或已确认的媒体请求。
- 消除 `tasks.ts` 对 FFmpeg 模块同时静态/动态导入造成的构建警告。
- “仅音频”在 HLS 没有独立音轨时，也会从视频所在播放列表提取音轨；直接复制失败时回退为 AAC 编码。

## 尚未覆盖与限制

- 尚未验证桌面端未运行时由 Native Messaging 自动唤醒；当前验证以桌面端已启动为前提。
- 尚未验证 Windows、macOS Intel、干净虚拟机，以及完全无 Python、Homebrew、FFmpeg 的系统级安装场景。
- 尚未使用 2–3 个公开视频进行站点兼容性验证；目前使用自建 HLS/MP4 测试页。
- 未验证 DRM、付费内容、复杂直播和需要站点私有签名的媒体，这些不属于首版支持范围。

## 阶段结论

第 0 阶段的核心技术可行性在当前 macOS 开发环境得到验证，可以进入第 1 阶段桌面 MVP。平台安装包、干净系统和公开站点的遗留验证并入第 1 阶段验收，不能据此认定全平台发布条件已满足。
