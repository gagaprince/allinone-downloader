import { FormEvent, useEffect, useState } from 'react';
import type {
  LiveEvent,
  LivePlatformInfo,
  LiveSession,
  LiveSubscription,
  PublicSettings,
  UpdateLiveSubscriptionInput,
} from '@downloader/shared';

type LivePageMode = 'monitors' | 'history';
type MonitorStatusFilter = 'all' | 'recording' | 'live' | 'offline' | 'checking' | 'error' | 'disabled';

const STATE_LABELS: Record<LiveSubscription['state'], string> = {
  disabled: '已停止监控',
  checking: '正在检测',
  offline: '未开播',
  live: '直播中',
  starting: '准备录制',
  recording: '录制中',
  stopping: '正在停止',
  error: '检测异常',
};

const SESSION_LABELS: Record<LiveSession['status'], string> = {
  starting: '准备中',
  recording: '录制中',
  stopping: '收尾中',
  completed: '已完成',
  failed: '异常结束',
  interrupted: '已中断',
};

const MONITOR_STATUS_FILTERS: Array<{ value: MonitorStatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'recording', label: '录制中 / 收尾中' },
  { value: 'live', label: '直播中' },
  { value: 'offline', label: '未开播' },
  { value: 'checking', label: '检测中' },
  { value: 'error', label: '检测异常' },
  { value: 'disabled', label: '已停止监控' },
];

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDuration(ms: number | undefined): string {
  const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatTime(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : '操作失败，请稍后重试';
}

function matchesKeyword(query: string, values: Array<string | undefined>): boolean {
  const keyword = query.trim().toLocaleLowerCase();
  if (!keyword) return true;
  return values.some((value) => value?.toLocaleLowerCase().includes(keyword));
}

function matchesMonitorStatus(subscription: LiveSubscription, filter: MonitorStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'recording') return ['starting', 'recording', 'stopping'].includes(subscription.state);
  return subscription.state === filter;
}

function LiveFilterBar(props: {
  platforms: Array<{ id: string; displayName: string }>;
  platformFilter: string;
  onPlatformChange: (value: string) => void;
  query: string;
  onQueryChange: (value: string) => void;
  searchPlaceholder: string;
  resultCount: number;
  totalCount: number;
  statusFilter?: MonitorStatusFilter;
  onStatusChange?: (value: MonitorStatusFilter) => void;
  onReset: () => void;
}) {
  const filtersActive = props.platformFilter !== 'all'
    || props.query.trim().length > 0
    || (props.statusFilter !== undefined && props.statusFilter !== 'all');

  return (
    <div className="live-filter-bar panel">
      <label className="live-filter-search">
        <span>搜索</span>
        <input
          type="search"
          value={props.query}
          placeholder={props.searchPlaceholder}
          aria-label={props.searchPlaceholder}
          onChange={(event) => props.onQueryChange(event.target.value)}
        />
      </label>
      <label>
        <span>平台</span>
        <select value={props.platformFilter} onChange={(event) => props.onPlatformChange(event.target.value)}>
          <option value="all">全部平台</option>
          {props.platforms.map((platform) => (
            <option key={platform.id} value={platform.id}>{platform.displayName}</option>
          ))}
        </select>
      </label>
      {props.statusFilter && props.onStatusChange && (
        <label>
          <span>状态</span>
          <select
            value={props.statusFilter}
            onChange={(event) => props.onStatusChange?.(event.target.value as MonitorStatusFilter)}
          >
            {MONITOR_STATUS_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
      )}
      <span className="live-filter-count">显示 {props.resultCount} / {props.totalCount}</span>
      {filtersActive && <button type="button" className="button subtle small" onClick={props.onReset}>清除筛选</button>}
    </div>
  );
}

export function LivePage(props: {
  mode: LivePageMode;
  defaultDirectory: string;
  cookieConfigured: boolean;
  onSettingsUpdated: (settings: PublicSettings) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
}) {
  const [platforms, setPlatforms] = useState<LivePlatformInfo[]>([]);
  const [subscriptions, setSubscriptions] = useState<LiveSubscription[]>([]);
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const [url, setUrl] = useState('');
  const [directory, setDirectory] = useState(props.defaultDirectory);
  const [notifyOnly, setNotifyOnly] = useState(false);
  const [autoRemux, setAutoRemux] = useState(true);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [sessionDeleteRequest, setSessionDeleteRequest] = useState<string[] | null>(null);
  const [deletingSessions, setDeletingSessions] = useState(false);
  const [historyPlatformFilter, setHistoryPlatformFilter] = useState('all');
  const [historyQuery, setHistoryQuery] = useState('');
  const [monitorPlatformFilter, setMonitorPlatformFilter] = useState('all');
  const [monitorQuery, setMonitorQuery] = useState('');
  const [monitorStatusFilter, setMonitorStatusFilter] = useState<MonitorStatusFilter>('all');

  async function refresh(): Promise<void> {
    try {
      const [nextPlatforms, nextSubscriptions, nextSessions] = await Promise.all([
        window.downloader.listLivePlatforms(),
        window.downloader.listLiveSubscriptions(),
        window.downloader.listLiveSessions(100),
      ]);
      setPlatforms(nextPlatforms);
      setSubscriptions(nextSubscriptions);
      setSessions(nextSessions);
    } catch (reason) {
      props.onError(errorMessage(reason));
    }
  }

  useEffect(() => {
    void refresh();
    const unsubscribe = window.downloader.onLiveEvent((event: LiveEvent) => {
      if (event.subscription) {
        const updated = event.subscription;
        setSubscriptions((current) => {
          const index = current.findIndex((item) => item.id === updated.id);
          if (index < 0) return [updated, ...current];
          const next = [...current];
          next[index] = updated;
          return next;
        });
      }
      if (event.session) {
        const updated = event.session;
        setSessions((current) => {
          const index = current.findIndex((item) => item.id === updated.id);
          if (index < 0) return [updated, ...current].slice(0, 100);
          const next = [...current];
          next[index] = updated;
          return next;
        });
      }
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    setDirectory(props.defaultDirectory);
  }, [props.defaultDirectory]);

  async function chooseDirectory(): Promise<void> {
    try {
      const selected = await window.downloader.chooseDirectory('task');
      if (selected) setDirectory(selected);
    } catch (reason) {
      props.onError(errorMessage(reason));
    }
  }

  async function addSubscription(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!url.trim()) {
      props.onError('请先粘贴直播间地址');
      return;
    }
    setAdding(true);
    try {
      const created = await window.downloader.createLiveSubscription({
        url: url.trim(),
        outputDirectory: directory,
        notifyOnly,
        autoRemuxMp4: autoRemux,
        segmentEnabled: true,
        segmentDurationSec: 3600,
      });
      setSubscriptions((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      setUrl('');
      const snapshot = await window.downloader.getSnapshot().catch(() => null);
      if (snapshot) props.onSettingsUpdated(snapshot.settings);
      props.onNotice('已添加直播监控，正在检测开播状态');
    } catch (reason) {
      props.onError(errorMessage(reason));
    } finally {
      setAdding(false);
    }
  }

  async function runAction(id: string, action: 'check' | 'start' | 'stop-monitor' | 'record' | 'stop-record' | 'delete'): Promise<void> {
    if (action === 'delete' && !window.confirm('删除这个直播监控？已录制的视频文件会保留。')) return;
    setBusyId(id);
    try {
      let updated: LiveSubscription | undefined;
      if (action === 'check') updated = await window.downloader.checkLiveSubscription(id);
      if (action === 'start') updated = await window.downloader.startLiveMonitor(id);
      if (action === 'stop-monitor') updated = await window.downloader.stopLiveMonitor(id);
      if (action === 'record') updated = await window.downloader.recordLiveNow(id);
      if (action === 'stop-record') updated = await window.downloader.stopLiveRecording(id);
      if (action === 'delete') await window.downloader.deleteLiveSubscription(id);
      if (updated) {
        setSubscriptions((current) => current.map((item) => item.id === id ? updated! : item));
      } else {
        setSubscriptions((current) => current.filter((item) => item.id !== id));
      }
      if (action === 'stop-record') props.onNotice('已停止本场录制；检测到下播前不会自动重录');
      if (action === 'stop-monitor') props.onNotice('已停止监控和当前录制');
      if (action === 'delete') props.onNotice('直播监控已删除，录制文件仍保留');
    } catch (reason) {
      props.onError(errorMessage(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function updateSettings(id: string, patch: UpdateLiveSubscriptionInput): Promise<void> {
    setBusyId(id);
    try {
      const updated = await window.downloader.updateLiveSubscription(id, patch);
      setSubscriptions((current) => current.map((item) => item.id === id ? updated : item));
    } catch (reason) {
      props.onError(errorMessage(reason));
    } finally {
      setBusyId(null);
    }
  }

  function toggleSessionSelection(id: string): void {
    setSelectedSessionIds((current) => current.includes(id)
      ? current.filter((sessionId) => sessionId !== id)
      : [...current, id]);
  }

  async function confirmSessionDeletion(deleteFiles: boolean): Promise<void> {
    if (!sessionDeleteRequest?.length) return;
    setDeletingSessions(true);
    try {
      const result = await window.downloader.deleteLiveSessions(sessionDeleteRequest, deleteFiles);
      const deleted = new Set(result.deletedIds);
      setSessions((current) => current.filter((session) => !deleted.has(session.id)));
      setSelectedSessionIds((current) => current.filter((id) => !deleted.has(id)));
      setSessionDeleteRequest(null);
      if (result.failedFileCount > 0) {
        props.onError(`已删除 ${result.deletedCount} 条记录；另有 ${result.failedFileCount} 个文件未能删除，对应记录已保留，可重试或选择仅删除记录。`);
      } else {
        props.onNotice(deleteFiles
          ? `已删除 ${result.deletedCount} 条录制记录及对应文件`
          : `已删除 ${result.deletedCount} 条录制记录，视频文件已保留`);
      }
    } catch (reason) {
      props.onError(errorMessage(reason));
    } finally {
      setDeletingSessions(false);
    }
  }

  const recordingCount = subscriptions.filter((item) => ['starting', 'recording', 'stopping'].includes(item.state)).length;
  const platformNames = platforms.map((platform) => platform.displayName).join('、');
  const platformShortNames = new Map(platforms.map((platform) => [
    platform.id,
    platform.displayName.replace(/直播$/, ''),
  ]));
  const platformOptions: Array<{ id: string; displayName: string }> = [...platforms];
  for (const platformId of new Set([
    ...sessions.map((session) => session.platformId),
    ...subscriptions.map((subscription) => subscription.platformId),
  ])) {
    if (!platformOptions.some((platform) => platform.id === platformId)) {
      platformOptions.push({ id: platformId, displayName: platformId });
    }
  }
  const visibleSessions = sessions.filter((session) => {
    if (historyPlatformFilter !== 'all' && session.platformId !== historyPlatformFilter) return false;
    return matchesKeyword(historyQuery, [
      session.anchorName,
      session.roomTitle,
      session.roomId,
      session.id,
      session.errorMessage,
      ...session.files.map((file) => file.path),
    ]);
  });
  const visibleSubscriptions = subscriptions.filter((subscription) => {
    if (monitorPlatformFilter !== 'all' && subscription.platformId !== monitorPlatformFilter) return false;
    if (!matchesMonitorStatus(subscription, monitorStatusFilter)) return false;
    return matchesKeyword(monitorQuery, [
      subscription.anchorName,
      subscription.roomTitle,
      subscription.roomId,
      subscription.inputUrl,
      subscription.canonicalUrl,
      subscription.lastErrorMessage,
    ]);
  });
  const deletableSessions = visibleSessions.filter((session) => !['starting', 'recording', 'stopping'].includes(session.status));
  const deleteRequestFileCount = new Set(sessions
    .filter((session) => sessionDeleteRequest?.includes(session.id))
    .flatMap((session) => session.files.map((file) => file.path))).size;
  const allDeletableSelected = deletableSessions.length > 0
    && deletableSessions.every((session) => selectedSessionIds.includes(session.id));

  function changeHistoryPlatform(value: string): void {
    setHistoryPlatformFilter(value);
    setSelectedSessionIds([]);
  }

  function changeHistoryQuery(value: string): void {
    setHistoryQuery(value);
    setSelectedSessionIds([]);
  }

  function resetHistoryFilters(): void {
    setHistoryPlatformFilter('all');
    setHistoryQuery('');
    setSelectedSessionIds([]);
  }

  function resetMonitorFilters(): void {
    setMonitorPlatformFilter('all');
    setMonitorQuery('');
    setMonitorStatusFilter('all');
  }

  if (props.mode === 'history') {
    return (
      <>
        <div className="page-heading">
          <div><span className="eyebrow">LIVE HISTORY</span><h2>直播录制历史</h2><p>按场次查看录制时长、文件大小和结束原因。</p></div>
          <div className="page-heading-actions">
            {selectedSessionIds.length > 0 && <span className="live-selection-count">已选 {selectedSessionIds.length} 场</span>}
            <button className="button danger-ghost" disabled={selectedSessionIds.length === 0} onClick={() => setSessionDeleteRequest([...selectedSessionIds])}>删除所选</button>
            <button className="button secondary" onClick={() => void refresh()}>刷新</button>
          </div>
        </div>
        {sessions.length > 0 && (
          <LiveFilterBar
            platforms={platformOptions}
            platformFilter={historyPlatformFilter}
            onPlatformChange={changeHistoryPlatform}
            query={historyQuery}
            onQueryChange={changeHistoryQuery}
            searchPlaceholder="搜索主播、标题、房间号或文件名"
            resultCount={visibleSessions.length}
            totalCount={sessions.length}
            onReset={resetHistoryFilters}
          />
        )}
        {sessions.length === 0 ? (
          <div className="empty-state"><div className="empty-icon">●</div><h3>还没有直播录制</h3><p>添加直播间并开启监控后，开播时会自动出现在这里。</p></div>
        ) : visibleSessions.length === 0 ? (
          <div className="empty-state live-filter-empty"><div className="empty-icon">⌕</div><h3>没有匹配的录制记录</h3><p>试试其他平台或关键字，也可以清除筛选查看全部记录。</p><button className="button secondary" type="button" onClick={resetHistoryFilters}>清除筛选</button></div>
        ) : (
          <>
            <div className="live-history-toolbar panel">
              <label className="live-select-all">
                <input
                  type="checkbox"
                  checked={allDeletableSelected}
                  disabled={deletableSessions.length === 0}
                  onChange={() => setSelectedSessionIds(allDeletableSelected ? [] : deletableSessions.map((session) => session.id))}
                />
                全选可删除记录
              </label>
              <span>正在录制的场次需先停止，再删除记录</span>
            </div>
            <div className="live-session-list panel">
              {visibleSessions.map((session) => {
                const active = ['starting', 'recording', 'stopping'].includes(session.status);
                return (
                  <article className="live-session-row" key={session.id}>
                    <input
                      className="live-session-checkbox"
                      type="checkbox"
                      aria-label={`选择 ${session.anchorName} 的录制记录`}
                      checked={selectedSessionIds.includes(session.id)}
                      disabled={active}
                      onChange={() => toggleSessionSelection(session.id)}
                    />
                    <div className="live-session-main">
                      <div className="live-session-title"><strong>{session.anchorName}</strong><span className={`live-status ${session.status}`}>{SESSION_LABELS[session.status]}</span></div>
                      <p>{session.roomTitle || session.roomId || session.id.slice(0, 8)}</p>
                      <small>{platformShortNames.get(session.platformId) || session.platformId} · {formatTime(session.startedAt)} · {formatDuration(session.durationMs)} · {formatBytes(session.downloadedBytes || session.files.filter((file) => file.format === 'ts').reduce((total, file) => total + (file.bytes || 0), 0))} · {session.files.length} 个文件</small>
                      {session.errorMessage && <em className="live-error-text">{session.errorMessage}</em>}
                    </div>
                    <div className="live-session-actions">
                      <button className="button subtle small" disabled={session.files.length === 0} onClick={() => void window.downloader.openLiveSessionFile(session.id)}>打开文件</button>
                      <button className="button subtle small" disabled={session.files.length === 0} onClick={() => void window.downloader.showLiveSessionInFolder(session.id)}>定位文件</button>
                      <button className="button danger-ghost small" disabled={active || deletingSessions} title={active ? '请先停止当前录制' : '删除这条录制记录'} onClick={() => setSessionDeleteRequest([session.id])}>删除</button>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
        {sessionDeleteRequest && (
          <div className="modal-backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget && !deletingSessions) setSessionDeleteRequest(null);
          }}>
            <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-live-title">
              <h2 id="delete-live-title">删除录制记录？</h2>
              <p>已选择 {sessionDeleteRequest.length} 场录制。你可以只删除列表记录，也可以同时删除对应的 MP4、TS 文件；文件删除后无法恢复。</p>
              <div className="delete-explanation">
                <span><strong>仅删除记录：</strong>保留所有视频文件，之后仍可在文件夹中查看。</span>
                <span><strong>同时删除文件：</strong>{`将删除所选场次对应的视频文件${deleteRequestFileCount > 0 ? `，共 ${deleteRequestFileCount} 个路径` : ''}；无法删除的文件会保留对应记录。`}</span>
              </div>
              <div className="confirm-dialog-actions">
                <button type="button" className="button subtle" disabled={deletingSessions} onClick={() => setSessionDeleteRequest(null)} autoFocus>取消</button>
                <button type="button" className="button secondary" disabled={deletingSessions} onClick={() => void confirmSessionDeletion(false)}>仅删除记录</button>
                <button type="button" className="button danger" disabled={deletingSessions} onClick={() => void confirmSessionDeletion(true)}>{deletingSessions ? '正在删除…' : '同时删除文件'}</button>
              </div>
            </section>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="page-heading">
        <div><span className="eyebrow">LIVE DOWNLOADS</span><h2>直播监控</h2><p>添加主播直播间，开播后自动录制；轮询和录制均在本机运行。</p></div>
        <div className="page-heading-actions">{recordingCount > 0 && <span className="live-recording-count">● {recordingCount} 场录制中</span>}</div>
      </div>

      <form className="panel live-add-panel" onSubmit={(event) => void addSubscription(event)}>
        <div className="live-add-title"><strong>添加直播间</strong><span>{platformNames ? `已接入：${platformNames}；粘贴链接后自动识别平台` : '正在读取已接入平台…'}</span></div>
        <div className="live-url-row">
          <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="粘贴受支持平台的直播间地址" aria-label="直播间地址" />
          <button className="button primary" type="submit" disabled={adding}>{adding ? '正在添加…' : '＋ 添加监控'}</button>
        </div>
        <div className="live-options-row">
          <label className="live-directory-field"><span>保存到</span><input value={directory} onChange={(event) => setDirectory(event.target.value)} /><button type="button" className="button subtle small" onClick={() => void chooseDirectory()}>选择目录</button></label>
          <label className="live-check-option"><input type="checkbox" checked={notifyOnly} onChange={(event) => setNotifyOnly(event.target.checked)} />仅监控状态，不自动录制</label>
          <label className="live-check-option"><input type="checkbox" checked={autoRemux} onChange={(event) => setAutoRemux(event.target.checked)} />自动转 MP4 并删除 TS（失败时保留 TS）</label>
        </div>
        {!props.cookieConfigured && <p className="live-cookie-hint">公开直播间可直接尝试；遇到平台风控或需要登录时，请到“视频下载器 → 登录态”导入对应网站的 Cookie。</p>}
      </form>

      {subscriptions.length > 0 && (
        <LiveFilterBar
          platforms={platformOptions}
          platformFilter={monitorPlatformFilter}
          onPlatformChange={setMonitorPlatformFilter}
          query={monitorQuery}
          onQueryChange={setMonitorQuery}
          searchPlaceholder="搜索主播、标题、房间号或链接"
          resultCount={visibleSubscriptions.length}
          totalCount={subscriptions.length}
          statusFilter={monitorStatusFilter}
          onStatusChange={setMonitorStatusFilter}
          onReset={resetMonitorFilters}
        />
      )}

      {subscriptions.length === 0 ? (
        <div className="empty-state live-empty"><div className="empty-icon">◉</div><h3>还没有监控的主播</h3><p>粘贴直播间地址开始监听。未开播时会按间隔自动复查。</p></div>
      ) : visibleSubscriptions.length === 0 ? (
        <div className="empty-state live-empty"><div className="empty-icon">⌕</div><h3>没有匹配的监控</h3><p>试试其他平台、状态或关键字，也可以清除筛选查看全部主播。</p><button className="button secondary" type="button" onClick={resetMonitorFilters}>清除筛选</button></div>
      ) : (
        <div className="live-subscription-list">
          {visibleSubscriptions.map((subscription) => {
            const busy = busyId === subscription.id;
            const recording = ['recording', 'starting', 'stopping'].includes(subscription.state);
            return (
              <article className="panel live-subscription-card" key={subscription.id}>
                <div className="live-card-main">
                  <div className="live-card-heading">
                    <div className="live-avatar">{(subscription.anchorName || platformShortNames.get(subscription.platformId) || '直').slice(0, 1)}</div>
                    <div className="live-card-title">
                      <strong>{subscription.anchorName || '未识别主播'}</strong>
                      <span className={`live-status ${subscription.state}`}>{STATE_LABELS[subscription.state]}</span>
                      {subscription.suppressAutoRecordUntilOffline && <span className="live-suppressed">本场已手动停止自动录制</span>}
                    </div>
                  </div>
                  <p className="live-room-title">
                    {platformShortNames.get(subscription.platformId) ? `${platformShortNames.get(subscription.platformId)} · ` : ''}
                    {subscription.roomTitle || subscription.inputUrl}
                  </p>
                  <div className="live-card-meta">
                    <span>最近检测 {formatTime(subscription.lastCheckedAt)}</span>
                    {subscription.monitorEnabled && subscription.nextCheckAt && !recording && <span>下次 {formatTime(subscription.nextCheckAt)}</span>}
                    {subscription.currentSessionId && sessions.find((item) => item.id === subscription.currentSessionId) && (
                      <span>{formatDuration(sessions.find((item) => item.id === subscription.currentSessionId)?.durationMs)} · {formatBytes(sessions.find((item) => item.id === subscription.currentSessionId)?.downloadedBytes)}</span>
                    )}
                  </div>
                  {subscription.lastErrorMessage && <div className="live-card-error">{subscription.lastErrorMessage}</div>}
                  <div className="live-card-settings">
                    <label>
                      <span>开播后</span>
                      <select
                        value={subscription.notifyOnly ? 'notify' : 'record'}
                        disabled={busyId === subscription.id}
                        onChange={(event) => void updateSettings(subscription.id, { notifyOnly: event.target.value === 'notify' })}
                      >
                        <option value="record">监控并自动录制</option>
                        <option value="notify">仅监控状态</option>
                      </select>
                    </label>
                    <label>
                      <span>录制完成</span>
                      <select
                        value={subscription.autoRemuxMp4 ? 'mp4' : 'ts'}
                        disabled={busyId === subscription.id}
                        title="转封装成功后删除 TS；失败或未开启时保留 TS"
                        onChange={(event) => void updateSettings(subscription.id, { autoRemuxMp4: event.target.value === 'mp4' })}
                      >
                        <option value="mp4">转 MP4 并删除 TS</option>
                        <option value="ts">保留 TS 原文件</option>
                      </select>
                    </label>
                  </div>
                </div>
                <div className="live-card-actions">
                  {subscription.monitorEnabled ? (
                    <button className="button subtle small" disabled={busy || recording || subscription.state === 'checking'} onClick={() => void runAction(subscription.id, 'check')}>立即检测</button>
                  ) : (
                    <button className="button secondary small" disabled={busy} onClick={() => void runAction(subscription.id, 'start')}>开始监控</button>
                  )}
                  {subscription.state === 'live' && (
                    <button className="button secondary small" disabled={busy} title="只录制当前这一场，不修改自动录制设置" onClick={() => void runAction(subscription.id, 'record')}>立即录制</button>
                  )}
                  {recording && (
                    <button className="button danger-ghost small" disabled={busy || subscription.state === 'stopping'} onClick={() => void runAction(subscription.id, 'stop-record')}>停止本场</button>
                  )}
                  {subscription.monitorEnabled && <button className="button subtle small" disabled={busy} onClick={() => void runAction(subscription.id, 'stop-monitor')}>停止监控</button>}
                  <button className="button danger-ghost small" disabled={busy} onClick={() => void runAction(subscription.id, 'delete')}>删除</button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
