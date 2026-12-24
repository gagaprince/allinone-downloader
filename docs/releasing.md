# GitHub Release 发布指南

更新日期：2026-12-24

本项目已经配置 GitHub Actions Release 流水线。推送稳定版本 Tag 后，会自动运行测试、构建各平台产物，并创建一个 **Draft Release（草稿发布）**；人工检查产物和发布说明后再正式发布。

## 发版节奏（项目规则）

- 每次新功能研发完成、自动化测试通过并完成必要人工冒烟后，默认发布一个独立的 `vX.Y.Z` Tag。
- `0.x` 阶段新增功能升级 minor（如 `0.2.0 -> 0.3.0`），修复和小优化升级 patch（如 `0.2.0 -> 0.2.1`）。
- 除非用户明确要求批量发布，否则不把多个已完成并验收的功能攒到同一个版本。
- Tag 推送即触发 Release 流水线；流水线只生成 Draft Release，正式 Publish 仍需人工确认。

## 自动产物

一次 `vX.Y.Z` 发布将构建：

| 产物 | 运行环境 | 说明 |
| --- | --- | --- |
| `Universal-Downloader-X.Y.Z-mac-arm64.dmg` / `.zip` | `macos-15` | Apple Silicon macOS 安装包和自动更新用 zip |
| `Universal-Downloader-X.Y.Z-mac-x64.dmg` / `.zip` | `macos-15-intel` | Intel macOS 安装包和 zip |
| `Universal-Downloader-X.Y.Z-win-x64.exe` | `windows-latest` | Windows NSIS 安装包 |
| `universal-downloader-extension-vX.Y.Z.zip` | `ubuntu-latest` | Chrome / Edge 扩展可上传或分发 zip |
| `SHA256SUMS.txt` | `ubuntu-latest` | 全部 Release 资产的 SHA-256 校验值 |

`.blockmap`、`latest-mac.yml` 和 `latest.yml` 也会一起上传，便于以后接入 `electron-updater`。当前应用内自动更新尚未接入。

## 发布前一次性配置

不配置任何签名密钥也可以完成构建和草稿发布，但 macOS / Windows 用户首次打开时会看到安全警告。

如需签名和公证，在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 配置：

| Secret 名称 | 用途 |
| --- | --- |
| `MAC_CSC_LINK` | macOS Developer ID 证书的 Base64 编码 `.p12` |
| `MAC_CSC_KEY_PASSWORD` | macOS `.p12` 密码 |
| `WIN_CSC_LINK` | Windows 代码签名证书的 Base64 编码 PFX |
| `WIN_CSC_KEY_PASSWORD` | Windows PFX 密码 |
| `APPLE_ID` | macOS 公证 Apple ID |
| `APPLE_APP_SPECIFIC_PASSWORD` | Apple ID 应用专用密码 |
| `APPLE_TEAM_ID` | Apple Developer Team ID |

Chrome Web Store 自动发布凭据当前不需要配置。流水线只生成扩展 zip；首次建议在 Chrome Web Store 后台手动上传并提交审核。

## macOS 提示“已损坏”

如果用户下载 DMG 后打开应用提示“已损坏”，先区分两种情况：

1. **安装包内的 `.app` 没有完整签名**：例如 electron-builder 完全跳过 macOS 签名，只有 Mach-O 文件自带的临时签名，缺少完整的 `CodeResources`。这是打包缺陷，必须在 CI 中修复并重新发版；不能只依赖用户执行命令。
2. **应用只有 ad-hoc 签名，且下载文件带有隔离属性**：未配置 Apple Developer ID 证书时，流水线会使用 `identity=-` 做本地临时签名，并在上传前执行 `codesign --verify --deep --strict`。这种包结构完整、可以在本机重签或移除隔离属性后运行，但它不是 Developer ID 签名，也没有经过 Apple 公证；通过浏览器下载后，Gatekeeper 仍可能提示“已损坏”或无法验证开发者。

已经安装旧的损坏包时，可在 macOS 终端执行：

```bash
xattr -cr "/Applications/Universal Downloader.app"
codesign --force --deep --sign - "/Applications/Universal Downloader.app"
```

然后重新打开应用。该方式只修复当前本机安装，不适合作为面向所有用户的正式分发方案。

要让普通用户直接打开 GitHub Release 中的 macOS 安装包，需要：

1. 加入 Apple Developer Program。
2. 创建并导出 `Developer ID Application` 证书为 `.p12`。
3. 将 `.p12` 的 Base64 内容写入 `MAC_CSC_LINK`，将 `.p12` 密码写入 `MAC_CSC_KEY_PASSWORD`：

   ```bash
   base64 -i /path/to/DeveloperIDApplication.p12 | pbcopy
   ```

4. 配置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID`，让流水线完成公证。
5. 发布后在干净 macOS 环境验证：

   ```bash
   codesign --verify --deep --strict --verbose=2 "/Applications/Universal Downloader.app"
   spctl --assess --type execute --verbose "/Applications/Universal Downloader.app"
   xcrun stapler validate "/Applications/Universal Downloader.app"
   ```

在证书和公证凭据配置完成前，Release 页面应明确说明 macOS 包为未公证的临时签名版本，并附上 `xattr -cr` 排障命令，避免用户把 Gatekeeper 拦截误认为下载文件损坏。

## 发布新版本

以 `0.2.0` 为例：

```bash
git switch main
git pull --ff-only origin main
npm ci

npm run version:set -- 0.2.0
```

然后编辑 `CHANGELOG.md`，确认存在 `## [0.2.0] - YYYY-MM-DD` 章节，并写清新增、变更、修复和已知问题。

本地校验版本和发布说明：

```bash
npm run version:check -- 0.2.0
npm run release:notes -- 0.2.0
npm run typecheck
npm test
npm run build
```

提交发布准备改动：

```bash
git add CHANGELOG.md package.json package-lock.json packages/shared/package.json apps/desktop/package.json apps/extension/package.json apps/extension/public/manifest.json
git commit -m "chore: release v0.2.0"
git tag v0.2.0
git push origin main
git push origin v0.2.0
```

推送 Tag 后打开 GitHub 仓库的 **Actions** 页面，等待 `Release` 工作流完成。工作流会：

1. 检出 Tag 对应代码。
2. 校验 5 处版本号和 `package-lock.json` 一致。
3. 从 `CHANGELOG.md` 提取当前版本说明。
4. 运行类型检查、全量测试和构建。
5. 创建草稿 Release。
6. 并行构建 macOS ARM64、macOS Intel、Windows x64 和扩展 zip。
7. 生成并上传 `SHA256SUMS.txt`。

工作流完成后，打开 GitHub 仓库的 **Releases** 页面，打开发布标题为 `v0.2.0` 的草稿：

- 确认发布说明和资产列表完整。
- 下载至少一个安装包和扩展 zip 做冒烟检查。
- 确认扩展 zip 解压后根目录直接包含 `manifest.json`。
- 点击 **Publish release** 正式发布。

## 重跑失败的发布

如果只是某个平台构建失败：

- 在 GitHub Actions 中打开对应运行，选择 **Re-run failed jobs**。
- 已上传的同名资产会使用 `--clobber` 覆盖，不会产生重复文件。

如果需要修改代码后重新发布同一个尚未公开的版本：

```bash
git add .
git commit -m "fix: release pipeline correction"
git tag -f v0.2.0
git push origin main
git push --force origin v0.2.0
```

已经正式 Publish 的 Release 不建议移动 Tag；应递增版本号重新发布，例如 `0.2.1`。

## Chrome / Edge 扩展

Release 中的 `universal-downloader-extension-vX.Y.Z.zip` 可用于：

- Chrome Web Store 或 Edge Add-ons 后台上传。
- 企业内部存档和分发。
- 解压后通过开发者模式加载。

普通用户直接下载 zip 后不能像安装 `.crx` 一样双击安装；正式面向 Chrome 用户仍建议通过 Chrome Web Store 发布。

## 版本号限制

当前扩展 `manifest.json` 使用 Chrome 支持的数字版本号，因此发布 Tag 使用稳定版格式 `vX.Y.Z`，例如 `v0.2.0`。暂不使用 `v0.2.0-rc.1` 这类预发布 Tag；发布前验证可以通过 Draft Release 和 Actions 产物完成。

## 仍需人工验收

自动化流水线负责构建、测试、归档和校验值，但不能替代以下验收：

- macOS ARM64、macOS Intel 和 Windows 11 干净环境安装。
- 未签名包的首次打开提示和签名公证后的安装体验。
- Chrome / Edge 扩展安装、Native Messaging 唤醒、下载和卸载清理。
- 内置 `ffmpeg`、`yt-dlp` 在无开发环境的机器上可执行。
- 直播平台真实开播检测和短时录制冒烟。

完整人工验收项见 [发布与验收清单](release-checklist.md)。
