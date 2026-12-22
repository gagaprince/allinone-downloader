# 第 2 阶段实施记录：Chrome 扩展联动

记录日期：2026-12-21

## 本阶段落地内容

- 扩展发送任务时同时携带当前页面 URL、页面标题、媒体 URL、媒体类型和该媒体所需的请求头。
- 按标签页隔离候选，使用 URL 哈希去重，最多保留 50 条；标签页跳转或关闭时清理。
- 仅在用户授权当前网站后记录 `webRequest` 媒体请求头；未授权标签页不再暂存全部请求头。
- 支持读取当前 `<video>` 元素的直接地址和 `blob:` 标记。
- 深度扫描由用户点击触发，只附加到当前标签页；最多运行 30 秒，随后自动分离并复位状态。
- 深度扫描期间额外接受 `Media` 类型请求及 `video/*`、`audio/*` 响应，减少不规范 URL 造成的漏检。
- 完成 Native Messaging 配对、随机令牌保存、本机 API 鉴权和任务创建。
- 桌面端退出后，扩展会清除失效连接并强制重新配对、唤醒桌面端，然后重试一次发送。
- 未安装、配对组件缺失、唤醒失败或连接中断时，显示中文安装/打开/重连指引。
- 修正候选列表默认选中项：第一个真实媒体候选会正确选中并显示选中样式，避免多个单选框默认状态不一致。

## 端到端验收

验证方式：Chrome for Testing 加载未打包扩展，打开自建 MP4/HLS 测试页，通过 Chrome DevTools 协议操作真实弹窗 DOM。

### 真实弹窗发送

最近一次结果：

```json
{
  "result": "passed",
  "nativeMessaging": true,
  "popupClick": true,
  "candidates": 4,
  "candidateTypes": ["hls", "mp4"],
  "selectedType": "mp4",
  "sourcePageUrl": "http://127.0.0.1:58694/",
  "pageTitle": "扩展嗅探测试页",
  "status": "completed",
  "bytes": 303756
}
```

验证点：

- 弹窗展示 HLS 和 MP4 候选。
- 实际点击候选和“发送到下载器”按钮后创建任务。
- 任务保留来源页面 URL 和标题。
- 桌面端完成下载，文件大小为 303756 字节。

### 桌面退出后的自动唤醒

在另一次运行中，先让扩展保存桌面连接，再终止桌面主进程，随后通过真实弹窗发送任务。结果：

```json
{
  "result": "passed",
  "popupClick": true,
  "wakeAfterDesktopExit": true,
  "status": "completed"
}
```

这验证了旧端口连接失败后的重新配对、Native Messaging 唤醒和发送重试，而不只是“桌面已启动时可以配对”。

### 深度扫描

- 点击“深度扫描当前视频”后，`deepScanning` 状态变为 `true`。
- 30 秒安全窗口结束后自动停止，状态恢复为 `false`。
- 验证期间没有把深度扫描改为后台常开能力。
- 测试同时确认：若通过外部调试协议占用同一标签页，可能干扰扩展调试器；该情况属于自动化工具冲突，不作为产品链路结论。

### 未安装/配对组件缺失引导

临时移走当前用户的 Native Messaging 清单以模拟未安装状态，扩展返回并展示：

```text
未检测到桌面端或配对组件。若尚未安装，请先安装万能下载器；若已安装，请打开一次桌面端后重试。
```

测试结束后清单已自动恢复。

## 自动化回归

```text
npm run typecheck   通过：shared、desktop、extension
npm test            通过：9 个测试文件、18 个测试
npm run build       通过：shared、desktop、extension
node --check scripts/verify-chrome-e2e.mjs  通过
```

## 尚未覆盖与限制

- 尚未用真实 `blob:` + Media Source Extensions 视频验证“发现分片并重建下载”；当前只验证深度扫描可启动和自动停止。
- 尚未在公开视频网站、真实登录态和实际目标视频上验收嗅探成功率。
- 尚未验证 Windows Chrome 的 Native Messaging 注册表、路径和唤醒行为。
- 当前以 Chrome for Testing 加载未打包扩展验证，未验证 Chrome Web Store 审核、正式扩展包和隐私权限说明。
- 尚未验证扩展更新后与旧桌面端的协议兼容流程；目前仅保留协议版本字段。

## 阶段结论

第 2 阶段的核心联动在 macOS 开发环境通过，尤其“桌面退出后仍可从弹窗恢复并创建任务”已完成实测，可以进入第 3 阶段稳定性与发布准备。真实 `blob:`、公开网站和 Windows 兼容性继续列入验收清单。
