# 直播监听与录制技术方案（Review）

状态：首版垂直切片已实现，真实直播链路待验收

日期：2026-12-23

分支：`feature/living`

> **当前落地说明（2026-12-24 更新）**：首版采用纯 TypeScript 页面/公开接口解析，没有引入 Python/streamget sidecar。已完成平台注册接口、订阅调度、录制状态机、FFmpeg 录制、JSON 持久化、IPC 和“视频下载器 / 直播下载器”二级导航。已有监控可随时切换仅通知/自动录制以及 MP4/TS 偏好；监控和历史均支持平台筛选与关键字搜索，监控另有状态筛选，添加表单分别记住上次使用目录。录制文件名包含开始时间，MP4 转封装成功且非空后自动删除 TS，失败则保留。录制历史支持勾选、单条/批量删除，并可选择仅删除记录或同时删除已授权目录内的文件；活动中的场次禁止删除。抖音支持整段分享口令、`roomInfo` 与 reflow 分享页结构；快手支持 `v.kuaishou.com` 分享短链的移动 H5 `window.INIT_STATE` 解析、`v.m.chenzhongtech.com/fw/live/<id>` 房间 ID 规范化、稳定主播页/个人主页跳转、`liveStream.playUrls` 解析及 `errorType` 风控识别；小红书支持完整主播主页、`/hina/livestream/` 直播间和 `xhslink.com` 短链，并从 `deeplink` 提取 FLV/HLS；哔哩哔哩通过 `room_init`、`get_info`、`Master/info` 和 `getRoomPlayInfo` 公开接口解析房间状态、主播标题与 FLV/HLS 候选，支持房间短号规范化和 `b23.tv` 短链跳转。小红书轮询优先使用原始分享入口，已保存的主播主页/直播间仅作备用，避免主页缺少 `liveStream` 时把真实直播误判为离线。四个平台均已注册，URL 匹配、多入口回退、直播/离线/回放、主要异常分类和调度逻辑已有测试。抖音和小红书各一条真实直播已完成流地址提取、FLV/TS 落盘、手动停止和 MP4 转封装验证；快手真实 `v.kuaishou.com` 分享短链和哔哩哔哩真实在线房间均已完成解析与 5 秒 TS 落盘验证；快手桌面稳定主播页无 Cookie 直连仍可能触发风控。自动下播收尾、长时间分段、HLS 录制、Cookie/风控和弱网重连仍需继续验证。

## 1. 评审结论

建议在现有 Electron 主进程中新增独立的 **Live Center（直播中心）**，不要把长期监控和普通视频下载直接塞进 `TaskManager`。

核心设计为：

```text
平台适配器插件（LivePlatformAdapter）
  → 统一的直播快照与错误模型
  → 调度器 / 订阅状态机
  → 录制容量管理
  → FFmpeg 录制器
  → 直播订阅、场次和文件记录
```

平台解析层必须与调度、录制、UI 解耦。新增平台时，只新增一个平台类并注册；如果平台由现有 `streamget` 支持，通常只需增加 URL 匹配、平台标识和解析器映射，不需要修改调度器或录制流程。

解析内核建议先做技术验证：**第一阶段通过独立解析进程接入 `streamget`，同时保留纯 TypeScript 适配器实现的可能**。不要在未验证真实直播间、Cookie、签名依赖和安装包体积前，直接把 Python/Node 运行时定为正式方案。

首版先实现 M1 垂直切片并用界面串联流程；M0 的三平台真实链路验证仍未完成。快手、小红书当前属于“适配器与 fixture 已落地、真实直播待验收”，因此三个平台都必须按实验性功能呈现，不能据此承诺长期监听成功率。

## 2. 现状与复用边界

### 2.1 可以复用的能力

| 现有模块 | 复用方式 |
| --- | --- |
| `CookieVault`、`cookieHeaderForUrl()` | 按平台和请求 URL 的域名、路径、有效期读取登录态 |
| `SettingsStore` | 代理、默认下载目录、目录授权和磁盘配置 |
| `findFfmpeg()` | 优先使用应用内置 FFmpeg，开发环境回退到 `ffmpeg-static` |
| `sanitizeFileName()`、`uniqueFilePath()` | 直播间标题、主播名、文件名清理和重名处理 |
| `redactSensitiveText()` | 清理日志、UI 错误中的签名参数、Cookie 和凭据 |
| `writeJsonFileAtomic()` | 订阅与场次记录的原子持久化 |
| IPC、preload、React 状态管理 | 新增直播页面和事件订阅，不向渲染进程暴露 Node 能力 |
| 本机 HTTP/WebSocket 服务 | 后续确有扩展提交直播订阅需求时再扩展，首版可不开放 |

### 2.2 不应直接复用的模型

现有 `DownloadTask` 表示一次有明确终点的 VOD 下载，具有进度、暂停、继续、合并、重试等语义。直播订阅则具有以下不同特征：

- 长期存在，可能数天持续监控；
- 同一直播间会产生多场直播和多个文件；
- 录制时长未知，可能持续数小时；
- 轮询、开播通知、下播检测和流地址刷新是独立生命周期；
- 用户可能“停止本场录制但继续监听”，这与取消下载不同；
- 应用重启后需要恢复监控，而不是简单重试失败任务。

因此采用三个核心实体：

```text
LiveSubscription   对一个直播间/主播的长期监控配置
LiveSession        某一次开播后的录制场次
RecordingAttempt   可选：同一场直播中的重连或 FFmpeg 启动尝试
```

首版可以只实现 `LiveSession`，在其内部记录重连次数，不单独建 `RecordingAttempt` 持久化实体。

## 3. 目标与非目标

### 3.1 首版目标

- 添加、编辑、删除、启用和停止直播间监控。
- 支持手动“立即检测”，展示检测中、未开播、直播中、录制中和异常状态。
- 开播后自动录制，下播或用户停止后正确收尾。
- 支持停止本场录制但继续监控，并避免同一场直播被立即自动重录。
- 支持画质选择、保存目录、TS 分段、录制后转封装 MP4。
- 支持 Cookie、HTTP 代理、磁盘空间预检和录制容量限制。
- 支持网络错误、解析失败、风控、Cookie 失效和流地址过期的分类展示与退避重试。
- 应用退出时安全停止 FFmpeg；重启后恢复订阅并清理异常场次。
- 新增平台只影响平台适配层及其注册信息。

### 3.2 首版非目标

- 不实现弹幕、评论、礼物、连麦和互动功能。
- 不实现 WebRTC、私有加密协议、DRM 或付费墙绕过。
- 不承诺覆盖所有短链、主播主页、地区和账号类型。
- 不做云端监控、远程上传、多设备同步和公开在线服务。
- 不做复杂的定时录制计划、外部 Webhook 和多渠道消息推送；可预留通知接口。
- 不把直播文件强行伪装成普通 VOD 任务。

## 4. 总体架构

```text
React 直播页面
  │ 白名单 IPC + live:* 事件
  ▼
LiveCenter / LiveManager
  ├─ SubscriptionStore       订阅持久化、迁移和校验
  ├─ SessionStore            场次与输出文件记录
  ├─ LiveScheduler           到期扫描、抖动、退避、并发限制
  ├─ LiveStateMachine        防止重复检测、重复开播和状态回退
  ├─ RecordingCoordinator    全局/平台录制容量、启动和停止
  ├─ LivePlatformRegistry    URL → 平台适配器
  ├─ LiveNotifier            系统通知，后续可扩展 Webhook
  └─ FfmpegLiveRecorder      长进程、进度、退出和异常处理
          │
          ▼
LiveResolver（接口）
  ├─ StreamgetResolver       独立 Python 解析进程，首选验证对象
  ├─ DirectHttpResolver      可选：平台原生 HTTP/HTML 适配器
  └─ BrowserResolver         可选：复用 Electron 会话处理复杂登录/签名
```

所有平台请求都在主进程或独立解析进程中执行。渲染进程只接收脱敏后的状态、错误和文件信息。

## 5. 核心数据模型

以下类型建议放到 `packages/shared/src`，供 desktop、preload 和 renderer 共用。平台 ID 使用 `string`，不要写成固定联合类型，否则每增加平台都要修改共享类型。

### 5.1 订阅

```ts
export type LiveQuality = 'source' | '1080p' | '720p' | 'worst';

export type LiveMonitorState =
  | 'disabled'
  | 'scheduled-paused'
  | 'checking'
  | 'offline'
  | 'live'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'error';

export interface LiveMonitorSchedule {
  timezone?: string;
  windows: Array<{
    start: string; // HH:mm
    end: string;   // HH:mm，允许跨天
    weekdays?: number[];
  }>;
}

export interface LiveSubscription {
  id: string;
  platformId: string;
  inputUrl: string;
  canonicalUrl?: string;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;

  monitorEnabled: boolean;
  notifyOnly: boolean;
  quality: LiveQuality;
  outputDirectory: string;
  filenameTemplate?: string;
  segmentEnabled: boolean;
  segmentDurationSec: number;
  autoRemuxMp4: boolean;

  schedule?: LiveMonitorSchedule;
  state: LiveMonitorState;
  pendingReason?: 'capacity' | 'recording-disabled' | 'manual-suppressed';
  lastErrorCode?: LiveErrorCode;
  lastErrorMessage?: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  lastLiveAt?: string;
  consecutiveFailures: number;

  currentSessionId?: string;
  suppressAutoRecordUntilOffline: boolean;
  createdAt: string;
  updatedAt: string;
  schemaVersion: 1;
}
```

`nextCheckAt` 必须使用完整时间戳，不能沿用 StreamCap 的 `datetime.time` 比较方式；后者在跨午夜和日期恢复时需要额外修正。

`suppressAutoRecordUntilOffline` 用于“停止录制但继续监控”：用户主动停止当前直播后，在检测到下播前不再自动开始同一场录制；检测到一次未开播后复位。

### 5.2 直播场次

```ts
export type LiveSessionStatus =
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type LiveSessionEndReason =
  | 'stream-ended'
  | 'user-stop'
  | 'monitor-stopped'
  | 'app-shutdown'
  | 'network-error'
  | 'resolver-error'
  | 'ffmpeg-error'
  | 'stall-timeout'
  | 'disk-full'
  | 'capacity-lost';

export interface LiveSession {
  id: string;
  subscriptionId: string;
  platformId: string;
  roomId?: string;
  anchorName: string;
  roomTitle?: string;

  status: LiveSessionStatus;
  endReason?: LiveSessionEndReason;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  downloadedBytes: number;
  speedBytesPerSecond?: number;
  files: LiveOutputFile[];
  errorCode?: LiveErrorCode;
  errorMessage?: string;
  reconnectCount: number;
}

export interface LiveOutputFile {
  path: string;
  format: 'ts' | 'flv' | 'mp4';
  bytes?: number;
  complete: boolean;
}
```

不得把带签名的播放地址、请求头、Cookie 或 FFmpeg 完整命令写入订阅、场次、日志和 IPC 公开响应。

## 6. 平台插件协议

### 6.1 统一适配器接口

```ts
export interface LivePlatformAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly urlPatterns: readonly RegExp[];
  readonly capabilities: LivePlatformCapabilities;

  match(inputUrl: URL): LiveUrlMatch | undefined;

  normalizeInput?(
    inputUrl: URL,
    context: LiveResolveContext,
  ): Promise<NormalizedLiveTarget>;

  resolve(
    request: LiveResolveRequest,
    context: LiveResolveContext,
  ): Promise<LiveSnapshot>;

  getRecordingHeaders?(
    stream: LiveStreamCandidate,
    context: LiveResolveContext,
  ): Promise<Record<string, string>>;
}

export interface LivePlatformCapabilities {
  stableRoomMonitoring: boolean;
  authorHomepageSupported: boolean;
  shortLinkSupported: boolean;
  cookieMode: 'none' | 'optional' | 'required';
  qualityLevels: readonly LiveQuality[];
  experimental?: boolean;
  notes?: string;
}

export interface LiveResolveRequest {
  inputUrl: string;
  canonicalUrl?: string;
  roomId?: string;
  quality: LiveQuality;
  forceRefresh?: boolean;
}

export interface LiveResolveContext {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly proxyUrl?: string;
  getCookieHeader(url: string): Promise<string | undefined>;
}
```

`match()` 只负责识别和提取房间线索。短链展开、作者主页到直播间的转换放在 `normalizeInput()`，避免把网络副作用放进 URL 匹配。

### 6.2 统一解析结果

```ts
export interface LiveSnapshot {
  isLive: boolean;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;
  liveStartedAt?: string;
  offlineReason?: 'not-started' | 'ended' | 'replay' | 'region-restricted' | 'unknown';
  streams: LiveStreamCandidate[];
  resolvedAt: string;
}

export interface LiveStreamCandidate {
  protocol: 'flv' | 'hls';
  url: string;
  quality: LiveQuality;
  height?: number;
  bitrate?: number;
  videoCodec?: 'h264' | 'h265' | 'unknown';
  headers?: Record<string, string>;
}
```

解析结果必须满足：

- `isLive=false` 只用于有明确证据的未开播、已下播或回放；
- 页面结构变化、JSON 解析失败、风控、超时和 Cookie 失效必须抛出 `LivePlatformError`；
- `isLive=true` 但没有可用流地址时返回 `STREAM_UNAVAILABLE`，不能误报为未开播；
- 流地址视为短期凭据，只保存在内存中，不持久化。

### 6.3 错误分类

```ts
export type LiveErrorCode =
  | 'UNSUPPORTED_URL'
  | 'INVALID_URL'
  | 'ROOM_NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'COOKIE_EXPIRED'
  | 'RISK_CONTROL'
  | 'REGION_BLOCKED'
  | 'NETWORK_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'PLATFORM_PARSE_CHANGED'
  | 'STREAM_UNAVAILABLE'
  | 'STREAM_EXPIRED'
  | 'RECORDING_CAPACITY_FULL'
  | 'DISK_FULL'
  | 'FFMPEG_UNAVAILABLE'
  | 'FFMPEG_ERROR'
  | 'STALL_TIMEOUT'
  | 'INTERNAL_ERROR';
```

不同错误决定不同调度策略。`AUTH_REQUIRED` 不应像普通网络错误一样高频重试；`PLATFORM_PARSE_CHANGED` 需要明确提示“平台页面可能已更新”，不能显示“主播未开播”。

### 6.4 注册与新增平台

```ts
export const livePlatformRegistry = new LivePlatformRegistry();

livePlatformRegistry.register(new DouyinPlatform());
livePlatformRegistry.register(new KuaishouPlatform());
livePlatformRegistry.register(new RedNotePlatform());
```

注册表的设计约束：

- 平台 ID 唯一；
- URL 规则不产生歧义；
- 能力声明与实际支持一致；
- 同一 URL 只能匹配一个明确优先级的适配器。

首版已实现平台 ID 重复检查，并按注册顺序返回第一个 URL 匹配项；因此新增适配器必须保证主机和路径规则不与已有平台重叠。后续平台增多时，可增加启动时 URL 冲突检测和显式优先级。

新增平台有两种方式：

1. **`streamget` 已支持**：后续可增加一个共用的 `StreamgetLivePlatform implements LivePlatformAdapter`，在子类中填写平台 ID、URL 规则、解析器名称和能力声明；若 Python 解析进程尚无该平台映射，只需在解析端增加对应映射。首版尚未引入这一分支。
2. **原生实现**：新增 `platforms/<id>.ts`，实现 `match()` 和 `resolve()`，必要时实现 `getRecordingHeaders()`，然后在 `app-main.ts` 中调用 `liveRegistry.register(new XxxPlatform())`。

调度器、录制器和存储不需要增加平台分支；直播表单通过 `listLivePlatforms()` 展示已接入平台并由 Registry 自动识别 URL，也不需要增加平台分支。平台专属逻辑不得泄漏到 `LiveManager` 或 `FfmpegLiveRecorder`。

## 7. 调度与状态机

### 7.1 调度模型

采用一个轻量定时 tick 加每房间 `nextCheckAt`，而不是每轮无差别请求全部房间：

```text
每 10–15 秒扫描一次
  → 找出 monitorEnabled 且 nextCheckAt <= now 的订阅
  → 跳过 checking / starting / recording / stopping
  → 检查 schedule、磁盘状态和解析并发容量
  → 获取订阅级互斥锁后执行检测
```

建议默认策略：

| 场景 | 下次检测间隔 |
| --- | --- |
| 普通未开播 | 180 秒，加 ±10% 随机抖动 |
| 仅通知且正在直播 | 600 秒或用户配置值 |
| 普通网络错误 | 30 秒起指数退避，最大 15 分钟 |
| 风控/解析结构变化 | 5–15 分钟退避，并展示错误 |
| Cookie 失效 | 暂停自动高频检测，更新 Cookie 后立即重试 |
| FFmpeg 异常退出且仍监控 | 10–30 秒后立即复查并刷新流地址 |
| 用户主动停止本场录制 | 保持监控，但同一场直播不自动重录 |

解析并发建议：全局最多 6 个，每平台默认最多 3 个；均可配置。并发限制只覆盖解析请求，不应阻塞 FFmpeg 录制循环。

### 7.2 状态流转

```text
disabled ──启动监控──→ checking
checking ──明确未开播──→ offline ──到期──→ checking
checking ──明确开播────→ live
live ──允许自动录制且有容量──→ starting → recording
live ──仅通知/容量满/用户抑制──→ live + pendingReason
recording ──下播或进程正常退出──→ stopping → completed
recording ──异常退出──→ failed/interrupted → checking（若仍监控）
checking ──可恢复错误──→ error ──退避到期──→ checking
error ──用户更新 Cookie/立即重试──→ checking
任意监控态 ──停止监控──→ stopping/disabled
```

需要两个独立概念：

- `monitorEnabled`：是否继续监听主播；
- `currentSessionId`：当前是否有一场正在进行的录制。

停止监控会同时停止当前录制；“停止本场录制”只结束 session，不修改 `monitorEnabled`。

### 7.3 防止重复任务

每个订阅至少使用以下保护：

- 内存中的 `inFlightChecks: Set<string>`；
- 订阅级异步互斥或状态 CAS；
- `starting`、`recording`、`stopping` 状态跳过状态检查；
- `currentSessionId` 与录制器进程表双重校验；
- 启动恢复时将旧进程留下的 `starting/recording/stopping` 场次标记为 `interrupted`。

不能仅依赖 UI 按钮禁用，因为定时任务、手动检测和重启恢复可能同时触发。

## 8. 录制设计

### 8.1 录制器接口

```ts
export interface LiveRecorder {
  start(options: StartLiveRecordingOptions): Promise<LiveRecordingHandle>;
  stop(sessionId: string, reason: LiveSessionEndReason): Promise<void>;
  onEvent(listener: LiveRecorderEventListener): () => void;
}
```

`FfmpegLiveRecorder` 负责：

- 选择 FLV/HLS 和画质；
- 构造参数并启动子进程；
- 采集进度和有限长度的错误日志；
- 响应停止、磁盘不足和卡死检测；
- 通知进程退出、文件完成和异常；
- 清理进程及定时器。

现有一次性 `runFfmpeg()` 不适合直接用于直播，因为它会等待结束、没有持续进度事件，也没有直播卡死监督。可以提取共享的进程查找和错误处理工具，但不应改变普通合并任务的行为。

### 8.2 输出与分段

首版建议：

- 直播录制默认保存为 **MPEG-TS**，音视频直接 copy；
- 默认每 3600 秒（1 小时）分段，分段文件名包含场次时间和序号；旧版默认的 1800 秒配置会在启动恢复时迁移为 3600 秒；
- 直播过程中不直接写 `+faststart` MP4，避免中断后文件不可用；
- 每个完整 TS 分段结束后可独立转封装为 MP4，不重新编码；
- 转封装失败或 MP4 为空时保留 TS；开启自动清理时，仅在 MP4 成功生成后删除对应 TS；
- 当前落地路径为“授权下载目录/主播名/YYYYMMDD_HHmmss_主播名_场次编号.ts”，所有路径经过清理和目录授权校验。

抖音 H.265 FLV 等兼容性问题由平台候选流排序处理；不兼容时回退 HLS，而不是让通用录制器包含平台特判。

### 8.3 停止与退出

正常停止流程：

1. 将场次置为 `stopping`，禁止重复 stop；
2. 优先向 FFmpeg 写入 `q` 或发送 `SIGINT`；
3. 等待最多 15 秒；
4. 仍未退出则终止进程，Windows 必要时结束进程树；
5. 等待退出并关闭 stderr、进度流和文件句柄；
6. 更新文件大小、时长和最终状态；
7. 若仍在监控，安排下一次直播状态检测。

应用退出时，先停止调度器接收新检测，再并发停止所有录制并等待有限时间，最后持久化状态。不能因为单个 FFmpeg 不退出而阻止整个应用退出。

### 8.4 异常与重连

以下情况需要刷新解析结果后重连：

- FFmpeg 非预期退出；
- 播放地址 403/404 或过期；
- 超过配置时间没有媒体进度或文件增长；
- 网络短暂中断。

建议区分：

- 已录制超过 25 秒后的异常退出：安排快速复查，若仍直播则开启重连；
- 启动后连续快速失败：累计失败次数并退避，避免生成大量小文件；
- 明确检测到下播：正常结束，不重连；
- 用户主动停止：不自动重连；
- 磁盘不足：停止所有相关录制并禁用新录制，但保留开播状态和监控。

重连仍属于同一直播 `LiveSession` 时，记录 `reconnectCount` 和多个输出文件；若实现复杂度较高，也可每次重连创建新的 attempt，但 UI 应归并到同一场直播。

### 8.5 录制容量

直播开始时间不可控，不能像 VOD 一样无限排队后再录。建议默认：

- 全局同时录制最多 3 场；
- 每平台最多 2 场；
- 达到上限时保留 `live` 状态和 `pendingReason='capacity'`，每 30–60 秒尝试获取容量；
- 用户可在设置中调整上限，并明确提示带宽和磁盘风险。

容量等待期间丢失的内容无法补回，UI 必须显示“直播中，但等待录制空位”，不能暗示正在完整录制。

## 9. 持久化与启动恢复

### 9.1 文件

沿用当前 JSON 方案，首版不引入 SQLite：

| 文件 | 内容 |
| --- | --- |
| `live-subscriptions.json` | 监控配置、调度时间、脱敏后的最近错误 |
| `live-sessions.json` | 最近场次、状态、输出文件、时长和重连次数 |

建议：

- 每个文件独立串行写入，避免并发写同一文件造成旧数据覆盖；
- 状态更新先修改内存，重要变更立即持久化，进度每 5–15 秒合并写入；
- 使用 `schemaVersion`、读取校验和未知字段保留/迁移策略；
- 场次记录默认最多保留 500 条，超出只淘汰记录，不自动删除视频；
- JSON 损坏时保留 `.corrupt-<timestamp>` 备份并展示错误，不静默清空用户订阅。

### 9.2 启动恢复

应用启动后：

1. 读取并校验订阅与场次；
2. 将残留的 `starting/recording/stopping` 场次标记为 `interrupted`，因为进程已随上次退出结束；
3. 清理内存中的控制器和进程表；
4. 对 `monitorEnabled=true` 的订阅安排启动后抖动检测；
5. 是否自动恢复监控由设置控制，默认恢复监控但不假定仍在录制；
6. 若上次因磁盘不足停止录制，先重新检查空间，再决定是否恢复。

## 10. IPC、事件与界面

### 10.1 IPC 建议

```text
live:list-subscriptions
live:create-subscription
live:update-subscription
live:delete-subscription
live:resolve-preview
live:check-now
live:start-monitor
live:stop-monitor
live:record-now
live:stop-recording
live:list-sessions
live:open-file
live:show-in-folder
live:update-settings
```

事件：

```text
live:subscription-updated
live:session-updated
live:notification
```

`live:resolve-preview` 用于添加前识别平台并展示主播、标题、能力和 Cookie 要求。所有输入继续校验 HTTP(S)、平台 host、目录权限和字段长度。

`live:record-now` 用于用户清除“本场手动停止抑制”并立即尝试录制；成功启动后将 `suppressAutoRecordUntilOffline` 复位。

### 10.2 页面结构

新增“直播”导航，建议包含：

- 监控列表：主播、平台、状态、最近检测、下次检测、当前时长/大小；
- 添加直播：URL、画质、保存目录、仅通知、分段和自动转 MP4；
- 录制历史：开播时间、结束原因、时长、文件大小、输出文件，以及勾选批量删除、仅删记录/同步删文件；
- 平台状态：Cookie 是否配置、是否解析异常、代理是否生效；
- 全局设置：轮询间隔、录制并发、分段时长、卡死阈值、启动恢复。

错误文案必须可行动，例如“小红书 Cookie 已失效，请重新导入后重试”，而不是统一显示“检测失败”。

首版可不扩展浏览器扩展。后续可让扩展把当前直播间 URL 发送到 `POST /api/live/subscriptions`，复用现有 Bearer token、Origin 校验和请求大小限制。

## 11. 平台适配注意事项

以下基于 2026-12-23 对 StreamCap `e1e8dbf` 和 `streamget 4.0.10` 的静态分析，只作为适配参考；平台接口随时可能变化。

| 平台 | 现有参考实现的判断方式 | 本方案注意事项 |
| --- | --- | --- |
| 抖音 | 房间 `status == 2` 视为直播中，提取 FLV/HLS；短链和作者主页可能走 App 数据解析 | 区分未开播、风控和签名失败；H.265 FLV 必要时回退 HLS；Cookie 可选但可能影响成功率 |
| 快手 | 有 Cookie 时可读取用户 `living`；页面中解析 `liveStream.playUrls` | 页面 JSON 结构变化与 IP/风控错误不能当成未开播；按 URL 域名注入 Cookie |
| 小红书 | 检查 `liveStream.liveStatus == "success"`，排除“回放”，再从 `deeplink` 提取流 | 标记为实验性；README 明确说明部分 `xhslink.com` 是一次性地址，不适合长期循环监控；优先验证稳定直播间/主播主页 |
| 哔哩哔哩 | `room_init.live_status == 1` 且非加密房间视为直播中；`getRoomPlayInfo` 遍历 `stream/format/codec/url_info` 拼接 FLV/HLS | 先把短号换算成正式 `room_id`；游客可能拿到较低清晰度，登录专属画质需要 Cookie；`-352/-412` 归类为风控 |

真实接入时应建立平台适配测试清单：

- 未开播直播间；
- 直播中直播间；
- 直播结束/回放；
- 不存在或注销房间；
- 短链重定向；
- 作者主页；
- 需要登录、Cookie 过期和风控；
- 不同清晰度和 H.264/H.265；
- 直播中途下播和流地址过期。

### 11.1 `streamget` 接入方式

建议解析端实现无界面的长驻进程，通过 stdio 上的换行分隔 JSON-RPC 通信：

```text
Node LiveResolverClient
  ── resolve(requestId, platform, url, quality, cookie, proxy) ──→ Python resolver
  ←── result / typed error / progress log ────────────────────────
```

要求：

- 请求带 ID、超时和取消能力；
- 解析进程不继承不必要的环境变量；
- URL、Cookie 和代理通过 JSON 传递，不拼接 shell 命令；
- 限制单请求超时、响应大小和并发；
- 进程崩溃后有限次数重启，连续失败进入熔断；
- stderr 日志脱敏并限制长度；
- 正式打包需要验证 Python 运行时、`streamget` 数据文件、PyExecJS 所需 JS 运行时及各平台二进制签名/公证。

M0 可以先用一次性 CLI 或本地 Python 环境验证，不必先做完整 RPC。若真实链路证明维护 Python/Node 双运行时的成本不可接受，再只针对抖音、快手实现 TypeScript `DirectHttpResolver`，上层模型和调度无需推翻。

## 12. 安全、隐私与合规

- 仅录制用户有权访问和保存的内容，不绕过 DRM、付费墙、私密授权或地区访问控制。
- Cookie 继续存入现有加密存储，只向匹配域名和路径的请求注入；平台 A 的 Cookie 不得发送给平台 B。
- 重定向和 CDN 请求需要重新判断域名，避免把平台 Cookie 泄露给无关第三方。
- 签名播放 URL、Authorization、Cookie 和完整 FFmpeg 参数不得进入持久化记录或日志。
- 通过 FFmpeg 命令行传递 Cookie 仍可能暴露给同机进程列表。实现时应优先使用平台必要的最小请求头；若 Cookie 确实必须传给录制器，需评估本机中继或其他隔离方式，并在发布前完成安全复核。
- 不把本机解析服务暴露到 `0.0.0.0`；如后续增加 HTTP API，继续使用随机端口、Bearer token 和 Origin 校验。
- 录制文件可能包含他人个人信息，UI 和文档应明确本地保存、删除和分享责任。
- StreamCap 为 Apache-2.0、`streamget` 为 MIT。可以参考架构和使用依赖；若复制其代码，必须保留对应版权、许可证和修改声明，不能只做口头“参考”。

## 13. 测试与验收

### 13.1 自动化测试

- URL 识别、短链规范化、平台优先级和未知平台。
- 平台 fixture：直播中、未开播、回放、风控、Cookie 失效、结构变化和无流地址。
- 调度器：到期、跨午夜、抖动、退避、手动检测、并发上限和调度重入。
- 状态机：重复检测、重复开播、停止后不重录、下播复位、容量等待和状态非法迁移。
- 持久化：原子写入、损坏 JSON、旧版本迁移、进度节流和启动恢复。
- 录制器：本地测试流、正常停止、异常退出、分段、转封装、超时 kill 和输出文件清理。
- Cookie 域匹配、敏感信息脱敏、目录越权和超长文件名。

真实平台测试不应依赖 CI 始终可用。CI 使用保存并脱敏的 HTML/JSON fixture；真实直播间测试作为单独的手动验收矩阵。

### 13.2 端到端验收

至少覆盖：

1. 未开播 → 开播 → 自动生成可播放文件 → 下播 → 正常收尾。
2. 直播中手动停止本场录制并继续监控，同一场不会马上重录；下一场可自动开始。
3. 监控中停止监控，FFmpeg 和子进程全部退出。
4. 录制中断网、恢复网络、流地址过期后刷新并重连。
5. 应用退出和强制结束后无孤儿 FFmpeg；重启后异常场次被标记，订阅按预期恢复。
6. 磁盘不足时停止写入并明确提示，不产生“录制中”的假状态。
7. 3 场并发录制 + 20 个监控订阅连续运行 24 小时，无任务泄漏、进程泄漏和日志无限增长。
8. 全局搜索日志和持久化文件，不出现 Cookie、Authorization 或完整签名流地址。

## 14. 分阶段实施

### M0：解析可行性验证（先行）

- 在隔离环境验证抖音、快手、小红书各至少一个稳定直播间 URL。
- 覆盖未开播和直播中两种状态，记录 Cookie、代理、JS 运行时和成功率。
- 验证 `streamget` 当前版本与 StreamCap 调用方式是否一致。
- 评估 Python sidecar、Node 运行时、安装包体积和签名/公证成本。
- 产出 go/no-go 结论：sidecar 或 TypeScript 原生适配。

### M1：可测试的直播核心垂直切片

- shared 类型、订阅/场次 Store、Registry、Scheduler、状态机。
- 提供本地 Mock 平台和本地 FFmpeg 测试流。
- 实现创建监控、自动开播、录制、停止、下播和重启恢复。
- 暂不完成精致 UI，可用基础页面或开发命令验证。

### M2：真实平台接入

- 先抖音、快手，再将小红书标为实验性接入。
- 接入 Cookie、代理、错误分类、流候选排序和清晰度映射。
- 完成真实直播间手动验收和平台 fixture。

当前进度：抖音、快手、小红书、哔哩哔哩适配器均已注册；抖音和小红书各完成一条真实直播的解析、短时 FLV 录制、停止和 MP4 转封装；快手真实 `v.kuaishou.com` 分享短链已完成移动 H5 解析和 5 秒 TS 落盘，哔哩哔哩完成真实在线房间解析和 5 秒 TS 落盘。快手桌面稳定主播页无 Cookie 直连仍可能触发风控，需登录态/低风控网络继续验收下播收尾。

### M3：完整桌面体验

- 直播列表、添加/编辑、历史、错误提示、设置和系统通知。
- 文件打开/定位、转 MP4、分段和目录授权。
- 容量限制、磁盘检查和卡死监督。

### M4：稳定性与发布

- 长稳测试、弱网测试、安装包 sidecar 验证、Windows/macOS 进程清理。
- 敏感信息审计、许可证审查、用户文档和隐私说明更新。

一名熟悉 TypeScript 的开发人员，在平台接口配合良好的情况下，M1–M3 初步可按 2–3 周估算；M0 和小红书适配存在较大外部不确定性，不能据此承诺正式发布时间。

## 15. 待评审决策

| 决策 | 建议 | 需要确认的原因 |
| --- | --- | --- |
| 解析内核 | 先验证 `streamget` sidecar，接口保留 TS 原生实现 | 开发速度与安装包/维护成本的权衡 |
| 首版平台 | 抖音、快手优先，小红书实验性 | 小红书一次性短链和页面稳定性风险更高 |
| 监控入口 | 优先稳定直播间/主播主页，不承诺所有分享短链 | 决定规范化与长期轮询可靠性 |
| 录制格式 | 默认 TS 分段，结束后按需转 MP4 | 直播中断时更安全 |
| 存储 | 首版 JSON，不引入 SQLite | 当前订阅和历史规模不大，减少迁移成本 |
| 默认并发 | 3 场录制、每平台 2 场、每平台解析 3 并发 | 需要平衡带宽、磁盘和风控 |
| 扩展联动 | 首版不做，桌面 IPC 优先 | 控制权限和协议范围 |
| 外部通知 | 仅预留接口，首版系统通知 | Webhook/邮件会扩大配置和安全测试范围 |

## 16. 主要风险

1. **平台解析失效**：这是长期维护成本，不是一次性开发问题；通过错误分类、fixture 和适配插件隔离。
2. **解析运行时打包复杂**：Python、PyExecJS/Node、二进制签名和体积可能抵消复用收益；由 M0 提前排除。
3. **风控与 Cookie**：高频轮询可能触发限制；使用抖动、并发上限、退避和域名隔离。
4. **流地址短期有效**：不能长期缓存 URL，重连前必须重新解析。
5. **重复录制与孤儿进程**：需要状态 CAS、进程表、退出监督和启动恢复共同保证。
6. **磁盘写满**：长时间直播比普通下载更容易耗尽磁盘；必须有预检、运行中检测和安全停止。
7. **小红书链接不可持续监控**：不能把“能解析一次”宣传为“支持长期监听”。
