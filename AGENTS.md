# 项目协作规则

本文件是 Codex / AI 编码助手在本仓库工作时必须遵守的项目规则。

## 功能交付与发版节奏

- 每次新功能完成开发、自动化测试和必要的人工冒烟后，默认收尾为一个独立的 Release Tag，不要只把已完成功能留在功能分支。
- 默认一个完整功能对应一个 `vX.Y.Z` Tag；除非用户明确要求批量发布，否则不要把多个已经完成并验收的功能攒到同一个版本。
- 版本号遵循语义化版本：
  - `0.x` 阶段新增功能升级 minor，例如 `0.2.0 -> 0.3.0`。
  - 缺陷修复、小优化和发布流水线修复升级 patch，例如 `0.2.0 -> 0.2.1`。
  - 进入 `1.0.0` 后，破坏性变更升级 major。
- 只有在版本号、`CHANGELOG.md`、类型检查、测试、构建和必要的手动验收都完成后，才允许提交 Release Commit 和打 Tag。
- 如果用户明确说“先不发版”“只提交代码”或功能仍在开发中，则只完成当前指定工作，不自动打 Tag。

## 发版前检查

发版前按顺序完成：

```bash
npm run version:set -- <X.Y.Z>
```

然后更新 `CHANGELOG.md`，必须包含对应版本章节和可阅读的发布说明。随后执行：

```bash
npm run version:check -- <X.Y.Z>
npm run release:notes -- <X.Y.Z>
npm run typecheck
npm test
npm run build
```

涉及桌面端、直播平台解析、录制、浏览器扩展或 Native Messaging 的改动，还应按改动范围完成真实页面、短链解析、开播检测、录制或扩展加载等手动冒烟。

确认工作区没有误提交以下本地产物：

- `apps/desktop/release/`
- `apps/extension/release/`
- `.tmp-*`
- 大型安装包、zip、视频和临时录制文件

## Tag 与发布流水线

Release Tag 必须使用带说明的 annotated tag，格式为 `vX.Y.Z`：

```bash
git add CHANGELOG.md package.json package-lock.json packages/shared/package.json apps/desktop/package.json apps/extension/package.json apps/extension/public/manifest.json
git commit -m "chore: release vX.Y.Z"
git tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin main
git push origin vX.Y.Z
```

推送 `v*` Tag 会自动触发 `.github/workflows/release.yml`。推送后需要查看 GitHub Actions，确认校验、桌面端安装包、扩展 zip 和 `SHA256SUMS.txt` 的状态；如果流水线失败，应定位并修复后继续跟进。

工作流只会创建或更新 Draft Release。除非用户明确要求“正式发布”“Publish release”，否则不要代替用户点击 GitHub 的 Publish release；应在 Draft 资产和发布说明检查完成后，由用户确认并发布。

已经正式 Publish 的 Release Tag 不可移动、删除或强制推送；如有问题，应递增版本号重新发布。仅针对尚未公开的 Draft Tag，且用户明确同意时，才允许修正后强制更新同名 Tag。

完整发布步骤、Secret 配置和重跑方式见 `docs/releasing.md`。
