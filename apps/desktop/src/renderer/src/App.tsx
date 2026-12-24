import { ReactNode, useEffect, useMemo, useState } from 'react';
import type {
  AppInfo,
  DownloadTask,
  ManagedDownloadFile,
  PublicSettings,
  YtDlpUpdateStatus,
} from '@downloader/shared';
import { NewTaskModal } from './new-task-modal';
import { ACTIVE_TASK_STATUSES, TaskCard, formatBytes, isTaskDeletable } from './task-card';
import { LivePage } from './live-page';

type Page = 'tasks' | 'files' | 'directories' | 'connection' | 'cookies' | 'engine' | 'live' | 'live-history';
type TaskFilter = 'all' | 'active' | 'paused' | 'completed' | 'failed';

const NAV_ITEMS: Array<{ page: Page; label: string; hint: string; icon: string }> = [
  { page: 'tasks', label: '任务管理', hint: '下载进度与历史', icon: '↓' },
  { page: 'files', label: '文件管理', hint: '批量移动已下载文件', icon: '▤' },
  { page: 'directories', label: '下载目录', hint: '默认保存位置', icon: '⌂' },
  { page: 'connection', label: '连接信息', hint: 'Chrome / Edge 扩展', icon: '⌁' },
  { page: 'cookies', label: '登录态', hint: '网站 Cookie 与隐私', icon: '◉' },
  { page: 'engine', label: '内核更新', hint: 'yt-dlp 与网络代理', icon: '⚙' },
];

const LIVE_NAV_ITEMS: Array<{ page: Page; label: string; hint: string; icon: string }> = [
  { page: 'live', label: '直播监控', hint: '自动检测与开播录制', icon: '◉' },
  { page: 'live-history', label: '录制历史', hint: '场次与视频文件', icon: '▤' },
];

const FILTERS: Array<{ value: TaskFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '下载中' },
  { value: 'paused', label: '已暂停' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
];

function PageHeading(props: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return (
    <div className="page-heading">
      <div>
        <span className="eyebrow">{props.eyebrow}</span>
        <h2>{props.title}</h2>
        <p>{props.description}</p>
      </div>
      {props.action && <div className="page-heading-actions">{props.action}</div>}
    </div>
  );
}

function EmptyState(props: { title: string; description: string }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">↓</div>
      <h3>{props.title}</h3>
      <p>{props.description}</p>
    </div>
  );
}

export function App() {
  const [page, setPage] = useState<Page>('tasks');
  const [videoNavOpen, setVideoNavOpen] = useState(true);
  const [liveNavOpen, setLiveNavOpen] = useState(true);
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [deleteRequest, setDeleteRequest] = useState<{ ids: string[] } | null>(null);
  const [deletingTasks, setDeletingTasks] = useState(false);
  const [proxyDraft, setProxyDraft] = useState('');
  const [proxySaving, setProxySaving] = useState(false);
  const [importingCookies, setImportingCookies] = useState(false);
  const [kernelStatus, setKernelStatus] = useState<YtDlpUpdateStatus | null>(null);
  const [kernelBusy, setKernelBusy] = useState<'check' | 'update' | null>(null);
  const [files, setFiles] = useState<ManagedDownloadFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set());
  const [moveDestination, setMoveDestination] = useState('');
  const [movingFiles, setMovingFiles] = useState(false);

  useEffect(() => {
    void window.downloader.getSnapshot().then((snapshot) => {
      setSettings(snapshot.settings);
      setProxyDraft(snapshot.settings.proxyUrl || '');
      setAppInfo(snapshot.appInfo);
      setTasks(snapshot.tasks);
    }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '无法读取应用状态'));

    const unsubscribeTasks = window.downloader.onTaskUpdated((task) => {
      setTasks((current) => {
        const index = current.findIndex((item) => item.id === task.id);
        if (index < 0) return [task, ...current].slice(0, 200);
        const next = [...current];
        next[index] = task;
        return next;
      });
    });
    const unsubscribeCookies = window.downloader.onCookiesUpdated(() => {
      void window.downloader.getSnapshot().then((snapshot) => setAppInfo(snapshot.appInfo)).catch(() => undefined);
    });
    return () => {
      unsubscribeTasks();
      unsubscribeCookies();
    };
  }, []);

  const activeCount = tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).length;
  const failedCount = tasks.filter((task) => task.status === 'failed').length;
  const pausedCount = tasks.filter((task) => task.status === 'paused').length;
  const completedCount = tasks.filter((task) => task.status === 'completed').length;
  const visibleTasks = useMemo(() => tasks.filter((task) => {
    if (taskFilter === 'active') return ACTIVE_TASK_STATUSES.has(task.status);
    if (taskFilter === 'paused') return task.status === 'paused';
    if (taskFilter === 'completed') return task.status === 'completed';
    if (taskFilter === 'failed') return task.status === 'failed';
    return true;
  }), [tasks, taskFilter]);
  const deletableTasks = visibleTasks.filter(isTaskDeletable);
  const allDeletableSelected = deletableTasks.length > 0
    && deletableTasks.every((task) => selectedTaskIds.has(task.id));
  const deleteDialogFileCount = deleteRequest?.ids.filter((id) => {
    return Boolean(tasks.find((task) => task.id === id)?.filePath);
  }).length || 0;
  const existingFiles = files.filter((file) => file.exists);
  const allFilesSelected = existingFiles.length > 0
    && existingFiles.every((file) => selectedFileIds.has(file.taskId));

  function clearMessages(): void {
    setError('');
    setNotice('');
  }

  function changeFilter(filter: TaskFilter): void {
    setTaskFilter(filter);
    setSelectedTaskIds(new Set());
  }

  function handleCreated(created: DownloadTask[]): void {
    setTasks((current) => [...created, ...current.filter((task) => !created.some((item) => item.id === task.id))].slice(0, 200));
    setNewTaskOpen(false);
    setPage('tasks');
    setTaskFilter('all');
    setNotice(created.length === 1 ? '已加入下载队列' : `已将 ${created.length} 个视频加入下载队列`);
    void window.downloader.getSnapshot().then((snapshot) => setSettings(snapshot.settings)).catch(() => undefined);
  }

  async function copyText(value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setNotice('已复制到剪贴板');
    } catch {
      setError('无法自动复制，请选中完整链接后手动复制');
    }
  }

  async function runTaskAction(action: 'pause' | 'resume' | 'cancel' | 'retry' | 'open' | 'show', id: string): Promise<void> {
    setError('');
    try {
      if (action === 'pause') await window.downloader.pauseTask(id);
      if (action === 'resume') await window.downloader.resumeTask(id);
      if (action === 'cancel') await window.downloader.cancelTask(id);
      if (action === 'retry') await window.downloader.retryTask(id);
      if (action === 'open') await window.downloader.openTaskFile(id);
      if (action === 'show') await window.downloader.showTaskInFolder(id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败');
    }
  }

  async function retryAllFailed(): Promise<void> {
    const failed = tasks.filter((task) => task.status === 'failed');
    if (failed.length === 0) return;
    setError('');
    try {
      for (const task of failed) await window.downloader.retryTask(task.id);
      setNotice(`已重新加入 ${failed.length} 个失败任务`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '批量重试失败');
    }
  }

  async function resumeAllPaused(): Promise<void> {
    const paused = tasks.filter((task) => task.status === 'paused');
    if (paused.length === 0) return;
    setError('');
    try {
      for (const task of paused) await window.downloader.resumeTask(task.id);
      setNotice(`已继续 ${paused.length} 个暂停任务`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '批量继续失败');
    }
  }

  function requestTaskDeletion(ids: string[]): void {
    const deletableIds = [...new Set(ids)].filter((id) => {
      const task = tasks.find((item) => item.id === id);
      return task ? isTaskDeletable(task) : false;
    });
    if (deletableIds.length === 0) {
      setError('活动中的任务需要先取消，然后才能删除');
      return;
    }
    clearMessages();
    setDeleteRequest({ ids: deletableIds });
  }

  function toggleTaskSelection(id: string): void {
    setSelectedTaskIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function confirmTaskDeletion(deleteFiles: boolean): Promise<void> {
    if (!deleteRequest || deletingTasks) return;
    const ids = deleteRequest.ids;
    setDeletingTasks(true);
    setError('');
    try {
      const remaining = await window.downloader.deleteTasks(ids, deleteFiles);
      setTasks(remaining);
      setSelectedTaskIds((current) => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
      setDeleteRequest(null);
      setNotice(deleteFiles ? `已删除 ${ids.length} 条任务及对应文件、临时分片` : `已删除 ${ids.length} 条任务记录，下载文件已保留`);
    } catch (reason) {
      const snapshot = await window.downloader.getSnapshot().catch(() => null);
      if (snapshot) setTasks(snapshot.tasks);
      setDeleteRequest(null);
      setError(reason instanceof Error ? reason.message : '删除任务失败');
    } finally {
      setDeletingTasks(false);
    }
  }

  async function chooseDefaultDirectory(): Promise<void> {
    try {
      const directory = await window.downloader.chooseDirectory('default');
      if (!directory) return;
      const snapshot = await window.downloader.getSnapshot();
      setSettings(snapshot.settings);
      setNotice(`默认下载目录已设为 ${directory}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '选择目录失败');
    }
  }

  async function saveProxy(): Promise<void> {
    setProxySaving(true);
    setError('');
    try {
      const updated = await window.downloader.updateSettings({ proxyUrl: proxyDraft.trim() });
      setSettings(updated);
      setProxyDraft(updated.proxyUrl);
      setNotice(updated.proxyUrl ? `下载代理已启用：${updated.proxyUrl}` : '已恢复直连');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存代理设置失败');
    } finally {
      setProxySaving(false);
    }
  }

  async function installNativeHost(): Promise<void> {
    try {
      const manifestPath = await window.downloader.installNativeHost();
      setNotice(`浏览器配对信息已写入：${manifestPath}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '安装浏览器配对失败');
    }
  }

  async function importCookies(): Promise<void> {
    setImportingCookies(true);
    setError('');
    try {
      const count = await window.downloader.importCookies();
      if (count === null) return;
      const snapshot = await window.downloader.getSnapshot();
      setAppInfo(snapshot.appInfo);
      setNotice(`已加密导入 ${count} 条 Cookie；仅在访问对应网站时使用`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '导入 Cookie 失败');
    } finally {
      setImportingCookies(false);
    }
  }

  async function checkKernelUpdate(): Promise<void> {
    setKernelBusy('check');
    setError('');
    try {
      const status = await window.downloader.checkYtDlpUpdate();
      setKernelStatus(status);
      setNotice(status.updateAvailable ? `发现 yt-dlp 新版本 ${status.latestVersion}` : 'yt-dlp 已是最新版本');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '检查更新失败');
    } finally {
      setKernelBusy(null);
    }
  }

  async function updateKernel(): Promise<void> {
    setKernelBusy('update');
    setError('');
    try {
      const status = await window.downloader.updateYtDlp();
      setKernelStatus(status);
      setNotice(`yt-dlp 已更新到 ${status.currentVersion || status.latestVersion}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '更新 yt-dlp 失败');
    } finally {
      setKernelBusy(null);
    }
  }

  async function refreshFiles(): Promise<void> {
    setFilesLoading(true);
    try {
      const result = await window.downloader.listManagedFiles();
      setFiles(result);
      setSelectedFileIds((current) => {
        const available = new Set(result.filter((file) => file.exists).map((file) => file.taskId));
        return new Set([...current].filter((id) => available.has(id)));
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '读取下载文件失败');
    } finally {
      setFilesLoading(false);
    }
  }

  function navigate(next: Page): void {
    setPage(next);
    if (LIVE_NAV_ITEMS.some((item) => item.page === next)) setLiveNavOpen(true);
    else setVideoNavOpen(true);
    clearMessages();
    if (next === 'files') void refreshFiles();
  }

  function toggleFileSelection(id: string): void {
    setSelectedFileIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function chooseMoveDestination(): Promise<void> {
    try {
      const directory = await window.downloader.chooseDirectory('move');
      if (directory) setMoveDestination(directory);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '选择目标文件夹失败');
    }
  }

  async function moveSelectedFiles(): Promise<void> {
    if (selectedFileIds.size === 0 || !moveDestination) return;
    setMovingFiles(true);
    setError('');
    try {
      const result = await window.downloader.moveTaskFiles([...selectedFileIds], moveDestination);
      setTasks(result.tasks);
      setSelectedFileIds(new Set());
      await refreshFiles();
      if (result.failures.length > 0) {
        setNotice(`已移动 ${result.movedCount} 个文件；${result.failures.length} 个失败`);
        setError(result.failures.join('\n'));
      } else {
        setNotice(`已将 ${result.movedCount} 个文件移动到 ${moveDestination}`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '批量移动文件失败');
    } finally {
      setMovingFiles(false);
    }
  }

  function renderTasks() {
    return (
      <>
        <PageHeading
          eyebrow="DOWNLOADS"
          title="下载任务"
          description="查看进度、完整来源地址和失败详情。"
          action={(
            <>
              {pausedCount > 0 && <button className="button subtle" onClick={() => void resumeAllPaused()}>全部继续 ({pausedCount})</button>}
              {failedCount > 0 && <button className="button subtle" onClick={() => void retryAllFailed()}>重试失败 ({failedCount})</button>}
              <button className="button primary" onClick={() => { clearMessages(); setNewTaskOpen(true); }}>＋ 新建任务</button>
            </>
          )}
        />
        <div className="filter-tabs">
          {FILTERS.map((filter) => {
            const count = filter.value === 'all' ? tasks.length : filter.value === 'active' ? activeCount : filter.value === 'paused' ? pausedCount : filter.value === 'completed' ? completedCount : failedCount;
            return (
              <button key={filter.value} type="button" className={taskFilter === filter.value ? 'active' : ''} onClick={() => changeFilter(filter.value)}>
                {filter.label}<span>{count}</span>
              </button>
            );
          })}
        </div>
        {deletableTasks.length > 0 && (
          <div className="task-selection-bar">
            <label className="select-all-tasks">
              <input type="checkbox" checked={allDeletableSelected} onChange={() => setSelectedTaskIds(allDeletableSelected ? new Set() : new Set(deletableTasks.map((task) => task.id)))} />
              全选当前列表
            </label>
            {selectedTaskIds.size > 0 && <span className="selected-task-count">已选 {selectedTaskIds.size} 项</span>}
            <span className="selection-spacer" />
            {completedCount > 0 && taskFilter === 'completed' && (
              <button className="button subtle small" onClick={() => requestTaskDeletion(visibleTasks.filter((task) => task.status === 'completed').map((task) => task.id))}>清除已完成</button>
            )}
            <button className="button danger-ghost small" disabled={selectedTaskIds.size === 0} onClick={() => requestTaskDeletion([...selectedTaskIds])}>批量删除</button>
          </div>
        )}
        {visibleTasks.length === 0 ? (
          <EmptyState title={tasks.length === 0 ? '还没有下载任务' : '这个分类暂无任务'} description={tasks.length === 0 ? '点击“新建任务”粘贴网址，或使用浏览器扩展发送视频。' : '切换其他分类查看任务。'} />
        ) : (
          <div className="task-list">
            {visibleTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                selected={selectedTaskIds.has(task.id)}
                selectable={isTaskDeletable(task)}
                onPause={(id) => void runTaskAction('pause', id)}
                onResume={(id) => void runTaskAction('resume', id)}
                onCancel={(id) => void runTaskAction('cancel', id)}
                onRetry={(id) => void runTaskAction('retry', id)}
                onOpen={(id) => void runTaskAction('open', id)}
                onShow={(id) => void runTaskAction('show', id)}
                onToggleSelected={toggleTaskSelection}
                onDelete={(id) => requestTaskDeletion([id])}
                onCopy={(value) => void copyText(value)}
              />
            ))}
          </div>
        )}
      </>
    );
  }

  function renderFiles() {
    return (
      <>
        <PageHeading eyebrow="LOCAL FILES" title="文件管理" description="仅管理已完成任务对应的文件；移动后任务中的保存位置会同步更新。" action={<button className="button subtle" onClick={() => void refreshFiles()} disabled={filesLoading}>{filesLoading ? '读取中…' : '刷新文件'}</button>} />
        <div className="panel file-manager-panel">
          <div className="file-toolbar">
            <label className="select-all-tasks"><input type="checkbox" checked={allFilesSelected} onChange={() => setSelectedFileIds(allFilesSelected ? new Set() : new Set(existingFiles.map((file) => file.taskId)))} />全选现有文件</label>
            <span className="selected-task-count">已选 {selectedFileIds.size} 个</span>
            <span className="selection-spacer" />
            <button className="button subtle small" type="button" onClick={() => void runTaskAction('show', [...selectedFileIds][0] || '')} disabled={selectedFileIds.size !== 1}>在文件夹中显示</button>
          </div>
          {files.length === 0 ? <EmptyState title="没有可管理的下载文件" description="下载完成后，文件会显示在这里。" /> : (
            <div className="file-list">
              {files.map((file) => (
                <label className={`file-row ${selectedFileIds.has(file.taskId) ? 'selected' : ''} ${file.exists ? '' : 'missing'}`} key={file.taskId}>
                  <input type="checkbox" checked={selectedFileIds.has(file.taskId)} disabled={!file.exists} onChange={() => toggleFileSelection(file.taskId)} />
                  <span className="file-icon">MEDIA</span>
                  <span className="file-copy"><strong>{file.title}</strong><small>{file.path}</small>{!file.exists && <em>文件已不存在或已被移动</em>}</span>
                  <span className="file-size">{file.exists ? formatBytes(file.size) : '缺失'}</span>
                  <span className="file-row-actions">
                    <button type="button" className="link-copy" onClick={(event) => { event.preventDefault(); void runTaskAction('open', file.taskId); }} disabled={!file.exists}>打开</button>
                    <button type="button" className="link-copy" onClick={(event) => { event.preventDefault(); void runTaskAction('show', file.taskId); }}>定位</button>
                  </span>
                </label>
              ))}
            </div>
          )}
          <div className="file-move-bar">
            <div className="move-destination"><span>移动到</span><code title={moveDestination}>{moveDestination || '请选择目标文件夹'}</code></div>
            <button className="button secondary" type="button" onClick={() => void chooseMoveDestination()}>选择目标文件夹</button>
            <button className="button primary" type="button" disabled={movingFiles || selectedFileIds.size === 0 || !moveDestination} onClick={() => void moveSelectedFiles()}>{movingFiles ? '正在移动…' : `移动所选 ${selectedFileIds.size} 个文件`}</button>
          </div>
        </div>
      </>
    );
  }

  function renderDirectories() {
    return (
      <>
        <PageHeading eyebrow="SAVE LOCATION" title="下载目录" description="扩展发送的任务使用这里的默认目录；手动新建任务时可以单独更改。" />
        <section className="panel settings-panel">
          <span className="settings-label">默认下载目录</span>
          <div className="large-directory-row"><code>{settings?.outputDirectory || '读取中…'}</code><button className="button primary" onClick={() => void chooseDefaultDirectory()}>更改默认目录</button></div>
          <p className="settings-help">新建任务和浏览器扩展发送的任务都会保存到此目录，除非在手动新建任务时选择了其他目录。</p>
        </section>
        <section className="panel settings-panel">
          <h3>已授权目录</h3>
          <p className="settings-help">只有通过目录选择器授权的位置才能用于下载或移动文件。</p>
          <div className="authorized-directories">{settings?.authorizedDirectories.map((directory) => <code key={directory}>{directory}</code>)}</div>
        </section>
      </>
    );
  }

  function renderConnection() {
    return (
      <>
        <PageHeading eyebrow="BROWSER BRIDGE" title="连接信息" description="在 Chrome、Edge 或 Ego Lite 中安装配套扩展后，即可发送当前页面或媒体流。" />
        <section className="panel settings-panel">
          <div className="info-row"><span>扩展 ID</span><code className="selectable-code">{appInfo?.extensionId || '读取中'}</code></div>
          <div className="info-row stack"><span>Chrome 配对清单</span><code className="wrap">{appInfo?.nativeManifestPath || '读取中'}</code></div>
          <div className="info-row stack"><span>Edge 配对清单</span><code className="wrap">{appInfo?.edgeNativeManifestPath || '读取中'}</code></div>
          <button className="button primary settings-action" onClick={() => void installNativeHost()}>重新安装 Chrome / Edge 配对</button>
          <p className="settings-help">重新加载扩展后，新的网站权限和候选排序规则才会生效。</p>
        </section>
      </>
    );
  }

  function renderCookies() {
    return (
      <>
        <PageHeading eyebrow="LOGIN STATE" title="登录态" description="按网站域名和路径使用 Cookie；敏感内容经系统安全存储加密，不写入任务记录。" />
        <section className="panel settings-panel">
          <div className="cookie-status"><span className={`status-dot ${appInfo?.cookieConfigured ? 'configured' : ''}`} /><span>{appInfo?.cookieConfigured ? '已导入 Cookie，下载时按域名和路径匹配使用。' : '尚未导入 Cookies.txt；公开视频通常不需要登录。'}</span></div>
          <button className="button primary settings-action" onClick={() => void importCookies()} disabled={importingCookies}>{importingCookies ? '正在导入…' : appInfo?.cookieConfigured ? '重新导入 Cookies.txt' : '导入 Cookies.txt'}</button>
          <p className="settings-help">Cookies.txt 导入会整份替换现有文件；浏览器扩展的“导入当前网站”会与其他网站记录合并。</p>
        </section>
        <section className="panel settings-panel">
          <h3>安全边界</h3>
          <ul className="feature-list">
            <li>本机接口仅监听 <code>127.0.0.1</code>，并校验随机配对令牌和扩展身份。</li>
            <li>完整链接可能包含临时签名；错误详情会移除 URL 查询参数。</li>
            <li>不绕过 DRM、付费墙、私有授权或网站访问控制。</li>
          </ul>
        </section>
      </>
    );
  }

  function renderEngine() {
    return (
      <>
        <PageHeading eyebrow="DOWNLOAD ENGINE" title="内核更新" description="管理 yt-dlp 更新和视频 CDN 网络连接。" />
        <section className="panel settings-panel">
          <h3>yt-dlp</h3>
          <p className="settings-help">网站解析内核可独立更新，无需等待整个应用发布。</p>
          {kernelStatus && <div className="kernel-version"><span>当前：{kernelStatus.currentVersion || '未知'}</span><span>最新：{kernelStatus.latestVersion}</span></div>}
          <div className="settings-button-row">
            <button className="button secondary" onClick={() => void checkKernelUpdate()} disabled={kernelBusy !== null}>{kernelBusy === 'check' ? '正在检查…' : '检查 yt-dlp 更新'}</button>
            {kernelStatus?.updateAvailable && <button className="button primary" onClick={() => void updateKernel()} disabled={kernelBusy !== null || activeCount > 0}>{kernelBusy === 'update' ? '正在下载并校验…' : '更新 yt-dlp'}</button>}
          </div>
          {activeCount > 0 && kernelStatus?.updateAvailable && <p className="settings-help">请等待下载任务结束后再更新内核。</p>}
        </section>
        <section className="panel settings-panel">
          <h3>视频下载代理</h3>
          <p className="settings-help">部分视频 CDN 直连缓慢或超时时，可填写本机 HTTP/HTTPS 代理；留空则直连。新任务和重试任务都会使用新设置。</p>
          <div className="proxy-setting">
            <label htmlFor="download-proxy">代理地址</label>
            <input id="download-proxy" value={proxyDraft} placeholder="http://127.0.0.1:7890" spellCheck={false} onChange={(event) => setProxyDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void saveProxy(); }} />
            <button className="button primary settings-action" onClick={() => void saveProxy()} disabled={proxySaving}>{proxySaving ? '保存中…' : '保存代理设置'}</button>
          </div>
        </section>
        {appInfo && (!appInfo.ytDlpAvailable || !appInfo.ffmpegAvailable) && (
          <section className="panel settings-panel warning-card">
            <h3>组件状态</h3><p>yt-dlp：{appInfo.ytDlpAvailable ? '已就绪' : '未找到'}</p><p>FFmpeg：{appInfo.ffmpegAvailable ? '已就绪' : '未找到'}</p>{!appInfo.ytDlpAvailable && <code>npm run fetch:yt-dlp</code>}
          </section>
        )}
      </>
    );
  }

  return (
    <div className="app-shell">
      <header className="titlebar">
        <div className="brand"><div className="brand-mark brand-icon"><img src="./app-icon.png" alt="当搂德图标" /></div><div><h1>当搂德</h1><p>普通视频与直播，统一在本机下载</p></div></div>
        <div className="header-status"><span className={`dot ${appInfo?.ytDlpAvailable && appInfo?.ffmpegAvailable ? 'healthy' : 'warning'}`} />{appInfo?.ytDlpAvailable && appInfo?.ffmpegAvailable ? '下载内核已就绪' : '部分下载组件未安装'}{activeCount > 0 && <span className="queue-count">{activeCount} 个活动任务</span>}</div>
      </header>
      <div className="workspace">
        <nav className="nav-sidebar">
          <button className={`nav-category ${NAV_ITEMS.some((item) => item.page === page) ? 'current' : ''}`} onClick={() => setVideoNavOpen((open) => !open)} aria-expanded={videoNavOpen}>
            <span className="nav-category-icon">↓</span>
            <span><strong>视频下载器</strong><small>普通视频、文件与应用设置</small></span>
            <span className={`nav-chevron ${videoNavOpen ? 'open' : ''}`}>⌄</span>
          </button>
          {videoNavOpen && <div className="nav-children">
            {NAV_ITEMS.slice(0, 3).map((item) => <button key={item.page} className={`nav-item ${page === item.page ? 'active' : ''}`} onClick={() => navigate(item.page)}><span className="nav-icon">{item.icon}</span><span><strong>{item.label}</strong><small>{item.hint}</small></span>{item.page === 'tasks' && activeCount > 0 && <em>{activeCount}</em>}</button>)}
            <div className="nav-subgroup-label">连接与设置</div>
            {NAV_ITEMS.slice(3).map((item) => <button key={item.page} className={`nav-item ${page === item.page ? 'active' : ''}`} onClick={() => navigate(item.page)}><span className="nav-icon">{item.icon}</span><span><strong>{item.label}</strong><small>{item.hint}</small></span></button>)}
          </div>}

          <button className={`nav-category live-category ${LIVE_NAV_ITEMS.some((item) => item.page === page) ? 'current' : ''}`} onClick={() => setLiveNavOpen((open) => !open)} aria-expanded={liveNavOpen}>
            <span className="nav-category-icon">●</span>
            <span><strong>直播下载器</strong><small>主播监控与自动录制</small></span>
            <span className={`nav-chevron ${liveNavOpen ? 'open' : ''}`}>⌄</span>
          </button>
          {liveNavOpen && <div className="nav-children">
            {LIVE_NAV_ITEMS.map((item) => <button key={item.page} className={`nav-item ${page === item.page ? 'active' : ''}`} onClick={() => navigate(item.page)}><span className="nav-icon">{item.icon}</span><span><strong>{item.label}</strong><small>{item.hint}</small></span></button>)}
          </div>}
          <div className="nav-footer">仅处理你有权访问和保存的内容</div>
        </nav>
        <main className="content-column">
          {notice && <div className="global-message notice-message" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice('')}>×</button></div>}
          {error && <div className="global-message error-message" role="alert"><span>{error}</span><button type="button" onClick={() => setError('')}>×</button></div>}
          {page === 'tasks' && renderTasks()}
          {page === 'files' && renderFiles()}
          {page === 'directories' && renderDirectories()}
          {page === 'connection' && renderConnection()}
          {page === 'cookies' && renderCookies()}
          {page === 'engine' && renderEngine()}
          {(page === 'live' || page === 'live-history') && (
            <LivePage
              mode={page === 'live-history' ? 'history' : 'monitors'}
              defaultDirectory={settings?.lastLiveOutputDirectory || settings?.outputDirectory || ''}
              cookieConfigured={appInfo?.cookieConfigured === true}
              onSettingsUpdated={setSettings}
              onNotice={setNotice}
              onError={setError}
            />
          )}
        </main>
      </div>
      {newTaskOpen && <NewTaskModal defaultDirectory={settings?.lastTaskOutputDirectory || settings?.outputDirectory || ''} defaultQuality={settings?.preferredQuality || 'best'} onClose={() => setNewTaskOpen(false)} onCreated={handleCreated} onSettingsUpdated={setSettings} />}
      {deleteRequest && (
        <div className="modal-backdrop">
          <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-task-title">
            <span className="eyebrow">DELETE TASKS</span><h2 id="delete-task-title">删除 {deleteRequest.ids.length} 条任务？</h2>
            <p>任务记录删除后无法恢复。请选择是否同时删除已下载到电脑的文件。</p>
            <div className="delete-explanation"><span><strong>仅删除记录：</strong>保留已完成文件和未完成的临时分片。</span><span><strong>同时删除文件：</strong>{deleteDialogFileCount > 0 ? `将永久删除其中 ${deleteDialogFileCount} 条任务对应的已下载文件，并清理临时分片。` : '将清理对应的临时下载文件；这些任务目前没有已完成文件。'}</span></div>
            <div className="confirm-dialog-actions"><button type="button" className="button subtle" onClick={() => setDeleteRequest(null)} disabled={deletingTasks} autoFocus>取消</button><button type="button" className="button secondary" onClick={() => void confirmTaskDeletion(false)} disabled={deletingTasks}>仅删除记录</button><button type="button" className="button danger" onClick={() => void confirmTaskDeletion(true)} disabled={deletingTasks}>{deletingTasks ? '正在删除…' : '同时删除文件'}</button></div>
          </section>
        </div>
      )}
    </div>
  );
}
