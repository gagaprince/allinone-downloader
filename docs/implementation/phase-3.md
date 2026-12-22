# 第 3 阶段实施记录：稳定性与发布准备

记录日期：2026-12-21

## 本阶段落地内容

### Cookie 安全与下载接入

- 桌面端侧边栏新增“导入 Cookies.txt”入口，显示当前是否已配置，并返回成功导入的记录数。
- 支持 Netscape Cookies.txt 和 `#HttpOnly_` 行；空文件、注释文件和无有效记录的文件会被拒绝。
- Cookie 使用 Electron `safeStorage` 的异步接口加密后写入 `cookies.enc`，文件权限为 `0600`；系统加密不可用时直接报错，不降级为明文。
- 解密遇到钥匙串变化或文件损坏时给出中文提示；系统要求重新加密时会回写新的密文。
- 临时 yt-dlp Cookie 文件以 `0600` 权限写入独立临时目录或任务私有目录，进程结束后删除。
- yt-dlp 通过 `--cookies <文件路径>` 读取 Cookie，不再把 Cookie 放入 `--add-header` 命令行参数。
- 全局 Netscape Cookie 已接入普通 MP4、HLS 播放列表、分片、AES 密钥和独立音轨请求；每次请求按域名、路径、`Secure` 和过期时间选择，避免把不匹配的 Cookie 发送到其他域名或路径。
- 扩展任务自带的 Cookie 优先于全局 Cookie；用于 yt-dlp 时按实际媒体地址确定 Cookie 域名，不再一律错误地使用来源页面域名。
- 任务创建、列表、详情、取消、重试以及任务更新回调中的 `requestHeaders` 统一为空对象；内部活动任务仍保留必要请求头，不影响下载。
- 任务落盘前删除 Cookie 和 Authorization；应用启动时再次清理旧任务记录中的这两类敏感头。Referer 和 User-Agent 保留用于失败重试。
- 非预期网络错误会移除 URL 查询参数，并隐藏错误文本中的 Cookie/Authorization 值；yt-dlp 输出只映射为固定中文错误，不直接展示原始请求信息。

### yt-dlp 独立更新

- 新增“检查 yt-dlp 更新”和“更新 yt-dlp”界面，查询 yt-dlp 官方 GitHub Releases，比较日期版本号。
- 更新包安装到用户数据目录 `bin/yt-dlp` 或 `bin/yt-dlp.exe`，优先于应用包内版本，不修改已签名的应用包内容。
- 下载限制为 200 MB；发布信息提供 SHA-256 digest 时先校验，再写入临时文件。
- 新二进制必须实际通过 `--version` 才会替换当前版本；替换时保留旧文件作为短暂备份，重命名失败会尝试恢复。
- 更新期间暂停任务队列；存在排队、解析中、下载中或合并中任务时禁止开始替换，新任务可排队但不会在更新过程中启动。
- 已实测 GitHub 官方接口：最新版本为 `2026.12.12`，macOS 和 Windows 资产均存在且提供 digest；当前内置版本也是 `2026.12.12`。

### 卸载清理与发布材料

- 新增 `--cleanup-local-data --confirm-cleanup` 启动清理流程，删除配对令牌、连接文件、任务历史、设置、Cookie、Native Messaging 启动器和用户更新的 yt-dlp。
- 清理只删除已知应用状态，不递归删除整个数据目录，因此误放在该目录中的视频或其他文件会保留。
- Windows NSIS 卸载脚本会删除已知状态文件、用户更新的内核、Chrome Native Messaging 清单和当前用户注册表项；用户下载目录不会被删除。
- 新增 `docs/privacy-policy.md`、`docs/chrome-web-store.md` 和 `docs/release-checklist.md`，覆盖权限理由、数据披露、签名公证、Windows 验收和剩余发布条件。

## 自动化验证

最终完整回归：

```text
npm run typecheck   通过：shared、desktop、extension
npm test            通过：13 个测试文件、31 项测试
npm run build       通过：shared、desktop、extension
```

本阶段新增或加强的覆盖：

- Netscape 记录计数、HttpOnly 前缀、域名/路径/Secure/过期时间匹配和请求头转换。
- 存储脱敏不修改活动任务；公开任务不返回任何请求头；任务更新事件同样脱敏。
- 本地 MP4 下载验证任务自带 Cookie 优先，以及全局 Cookie 在无请求头时按请求注入。
- 旧任务中的 Cookie 和 Authorization 在初始化时被清除。
- CookieVault 加密、解密、权限、无效文件和系统加密不可用时的拒绝行为。
- yt-dlp 版本比较，以及本地发布服务中的下载、SHA-256、可执行性验证、替换和再次检查。
- 错误信息中的签名查询参数和凭据值清理。
- 清理命令必须显式确认，且只删除已知应用状态。

真实 Electron 系统钥匙串验证：

```json
{"result":"passed","encryption":"safeStorage","count":1}
```

验证使用临时 Cookie，确认密文文件不含原始秘密、往返内容一致且 POSIX 权限为 `0600`，结束后已删除临时文件。该结果来自当前 macOS 开发环境，不代表 Windows DPAPI 或干净虚拟机已验收。

## 构建与打包验证

- 已重新构建 macOS ARM64 应用、ZIP 和 DMG。
- `hdiutil verify` 对 `Universal Downloader-0.1.0-arm64.dmg` 校验通过。
- 打包内 yt-dlp 为 `2026.12.12`，FFmpeg 可独立运行。
- `npm run verify:packaged` 通过：打包应用启动、本机 API 创建任务、MP4 下载完成、23 字节内容校验一致。
- 本次打包使用 `CSC_IDENTITY_AUTO_DISCOVERY=false`，仅用于开发验收，不是已签名或已公证的正式发布包。

## 尚未完成与禁止误判

- 尚未使用 Apple Developer ID 签名、公证或 stapling；DMG 校验只证明镜像完整性。
- 尚未进行 Windows 代码签名、SmartScreen、NSIS 实际安装/卸载和注册表清理验证。
- 尚未验证 macOS Intel、Windows 11 和干净虚拟机中的系统钥匙串、内置依赖及卸载流程。
- Electron 应用自身的自动更新尚未实现；当前完成的是 yt-dlp 内核独立更新。正式应用更新仍需确定发布源、更新提供商和签名策略。
- 尚未在真实登录态公开网站上验证 Cookie 导入成功率，也未完成真实 `blob:` + MSE 场景验收。
- 尚未提交 Chrome Web Store；隐私政策中的开发者联系信息和公开 HTTPS 地址仍待填写，商店截图和宣传素材仍待准备。
- 尚未进行大规模磁盘不足、网络中断、损坏任务 JSON、并发持久化压力和长时间运行测试。

## 阶段结论

第 3 阶段的本机开发、安全加固、内核更新、清理入口和发布材料已完成，自动化与 macOS 开发包验收通过，可以进入第 4 阶段功能评估与开发。但由于签名公证、Windows/干净系统、商店审核和应用自动更新仍有外部依赖，**当前版本不能标记为“正式发布就绪”**。
