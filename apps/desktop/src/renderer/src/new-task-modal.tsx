import { FormEvent, useEffect, useState } from 'react';
import type {
  DownloadTask,
  PublicSettings,
  QualityPreference,
  ResolvedMedia,
  ResolvedPlaylist,
} from '@downloader/shared';

const QUALITY_OPTIONS: Array<{ value: QualityPreference; label: string }> = [
  { value: 'best', label: '最佳画质（自动合并音轨）' },
  { value: '1080p', label: '1080p 上限' },
  { value: '720p', label: '720p 上限' },
  { value: 'mp4', label: 'MP4 兼容版（H.264 / AAC）' },
  { value: 'audio', label: '仅音频（M4A / MP3）' },
];

function formatDuration(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return '';
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);
  if (minutes < 60) return `${minutes}:${String(remaining).padStart(2, '0')}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
}

export function NewTaskModal(props: {
  defaultDirectory: string;
  defaultQuality: QualityPreference;
  onClose: () => void;
  onCreated: (tasks: DownloadTask[]) => void;
  onSettingsUpdated: (settings: PublicSettings) => void;
}) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [outputDirectory, setOutputDirectory] = useState(props.defaultDirectory);
  const [includeSubtitles, setIncludeSubtitles] = useState(false);
  const [quality, setQuality] = useState<QualityPreference>(props.defaultQuality);
  const [preview, setPreview] = useState<ResolvedMedia | null>(null);
  const [previewSource, setPreviewSource] = useState('');
  const [playlist, setPlaylist] = useState<ResolvedPlaylist | null>(null);
  const [playlistSource, setPlaylistSource] = useState('');
  const [selectedEntries, setSelectedEntries] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<'preview' | 'playlist' | 'download' | 'batch' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setOutputDirectory(props.defaultDirectory);
  }, [props.defaultDirectory]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) props.onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, props.onClose]);

  function resetResolved(): void {
    setPreview(null);
    setPreviewSource('');
    setPlaylist(null);
    setPlaylistSource('');
    setSelectedEntries(new Set());
  }

  function requireUrl(): boolean {
    if (url.trim()) return true;
    setError('请先粘贴视频页面或媒体地址');
    return false;
  }

  async function handlePreview(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (!requireUrl()) return;
    setBusy('preview');
    setError('');
    setPlaylist(null);
    setPlaylistSource('');
    try {
      const resolved = await window.downloader.preview({
        sourcePageUrl: url.trim(),
        pageTitle: title.trim() || undefined,
        preferredQuality: quality,
      });
      setPreview(resolved);
      setPreviewSource(url.trim());
      setTitle(resolved.title);
    } catch (reason) {
      setPreview(null);
      setError(reason instanceof Error ? reason.message : '解析失败');
    } finally {
      setBusy(null);
    }
  }

  async function handlePlaylistPreview(): Promise<void> {
    if (!requireUrl()) return;
    setBusy('playlist');
    setError('');
    setPreview(null);
    try {
      const resolved = await window.downloader.previewPlaylist({
        sourcePageUrl: url.trim(),
        preferredQuality: quality,
      });
      setPlaylist(resolved);
      setPlaylistSource(url.trim());
      setSelectedEntries(new Set(resolved.entries.map((entry) => entry.index)));
    } catch (reason) {
      setPlaylist(null);
      setPlaylistSource('');
      setError(reason instanceof Error ? reason.message : '展开播放列表失败');
    } finally {
      setBusy(null);
    }
  }

  function toggleEntry(index: number): void {
    setSelectedEntries((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  async function handleBatchDownload(): Promise<void> {
    if (!playlist || playlistSource !== url.trim()) return;
    const entries = playlist.entries.filter((entry) => selectedEntries.has(entry.index));
    if (entries.length === 0) {
      setError('请至少选择一个播放列表条目');
      return;
    }
    setBusy('batch');
    setError('');
    try {
      const created = await window.downloader.createTasks(entries.map((entry) => ({
        sourcePageUrl: entry.webpageUrl || playlist.pageUrl,
        pageTitle: entry.title,
        playlistIndex: entry.webpageUrl ? undefined : entry.index,
        preferredQuality: quality,
        downloadSubtitles: includeSubtitles,
        outputDirectory,
      })));
      props.onCreated(created);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '批量创建任务失败');
    } finally {
      setBusy(null);
    }
  }

  async function handleDownload(): Promise<void> {
    if (!requireUrl()) return;
    setBusy('download');
    setError('');
    setPlaylist(null);
    setPlaylistSource('');
    try {
      const source = preview && previewSource === url.trim() ? preview : null;
      const task = await window.downloader.createTask({
        sourcePageUrl: url.trim(),
        pageTitle: title.trim() || source?.title,
        mediaUrl: source?.mediaUrl,
        mediaType: source?.mediaType,
        preferredQuality: quality,
        downloadSubtitles: includeSubtitles,
        outputDirectory,
      });
      props.onCreated([task]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建下载任务失败');
    } finally {
      setBusy(null);
    }
  }

  async function chooseDirectory(): Promise<void> {
    try {
      const directory = await window.downloader.chooseDirectory('task');
      if (directory) setOutputDirectory(directory);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '选择目录失败');
    }
  }

  async function changeQuality(next: QualityPreference): Promise<void> {
    setQuality(next);
    try {
      const updated = await window.downloader.updateSettings({ preferredQuality: next });
      props.onSettingsUpdated(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存清晰度设置失败');
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) props.onClose();
    }}>
      <section className="new-task-dialog" role="dialog" aria-modal="true" aria-labelledby="new-task-title">
        <div className="modal-header">
          <div>
            <span className="eyebrow">NEW DOWNLOAD</span>
            <h2 id="new-task-title">新建下载</h2>
          </div>
          <button type="button" className="modal-close" onClick={props.onClose} disabled={Boolean(busy)} aria-label="关闭">×</button>
        </div>

        <div className="new-task-body">
          <form onSubmit={(event) => void handlePreview(event)}>
            <label className="field-label" htmlFor="task-url">视频页面、m3u8 或 MP4 地址</label>
            <div className="url-row">
              <input
                id="task-url"
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value);
                  resetResolved();
                }}
                placeholder="https://example.com/watch/…"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
              <button className="button secondary" type="submit" disabled={busy !== null}>
                {busy === 'preview' ? '解析中…' : '解析'}
              </button>
              <button
                className="button subtle playlist-parse-button"
                type="button"
                disabled={busy !== null}
                onClick={() => void handlePlaylistPreview()}
                title="展开 yt-dlp 支持的视频合集，最多前 100 项"
              >
                {busy === 'playlist' ? '展开中…' : '展开列表'}
              </button>
            </div>
          </form>

          {preview && previewSource === url.trim() && (
            <div className="preview-card">
              <div className="preview-icon">MEDIA</div>
              <div className="preview-info">
                <label htmlFor="task-title">文件名</label>
                <input id="task-title" value={title} onChange={(event) => setTitle(event.target.value)} />
                <p>
                  {preview.engine === 'yt-dlp' ? 'yt-dlp 解析' : '通用媒体解析'}
                  {preview.duration ? ` · ${formatDuration(preview.duration)}` : ''}
                  {preview.variants.length > 0 ? ` · ${preview.variants.map((variant) => variant.label).slice(-5).join(' / ')}` : ''}
                </p>
              </div>
            </div>
          )}

          {playlist && playlistSource === url.trim() && (
            <div className="playlist-card">
              <div className="playlist-heading">
                <div>
                  <strong title={playlist.title}>{playlist.title}</strong>
                  <span>已载入 {playlist.entries.length} 项{playlist.truncated ? '；仅显示开头部分' : ''}</span>
                </div>
                <button
                  className="button subtle small"
                  type="button"
                  onClick={() => setSelectedEntries(selectedEntries.size === playlist.entries.length
                    ? new Set()
                    : new Set(playlist.entries.map((entry) => entry.index)))}
                >
                  {selectedEntries.size === playlist.entries.length ? '取消全选' : '全选'}
                </button>
              </div>
              <div className="playlist-entries">
                {playlist.entries.map((entry) => (
                  <label className="playlist-entry" key={`${entry.index}-${entry.title}`}>
                    <input type="checkbox" checked={selectedEntries.has(entry.index)} onChange={() => toggleEntry(entry.index)} />
                    <span className="playlist-entry-index">{entry.index}</span>
                    <span className="playlist-entry-title" title={entry.title}>{entry.title}</span>
                    {entry.duration ? <span className="playlist-entry-duration">{formatDuration(entry.duration)}</span> : null}
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="task-directory-field">
            <label className="field-label" htmlFor="task-directory">本次下载目录</label>
            <div className="directory-input-row">
              <input id="task-directory" value={outputDirectory} readOnly spellCheck={false} />
              <button className="button secondary" type="button" onClick={() => void chooseDirectory()} disabled={busy !== null}>
                更改目录
              </button>
            </div>
            <p>扩展发送的任务始终使用“下载目录”页面中设置的默认目录。</p>
          </div>

          <div className="task-quality-row">
            <label htmlFor="task-quality">下载清晰度</label>
            <select id="task-quality" value={quality} onChange={(event) => void changeQuality(event.target.value as QualityPreference)}>
              {QUALITY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </div>

          <label className="subtitle-option">
            <input type="checkbox" checked={includeSubtitles} onChange={(event) => setIncludeSubtitles(event.target.checked)} />
            <span>嵌入可用字幕（yt-dlp 自动字幕、通用 HLS 中文或英文字幕；没有时不影响下载）</span>
          </label>

          {error && <div className="message error-message" role="alert">{error}</div>}
        </div>

        <div className="modal-footer">
          <button className="button subtle" type="button" onClick={props.onClose} disabled={Boolean(busy)}>取消</button>
          {playlist && playlistSource === url.trim() ? (
            <button className="button primary" type="button" disabled={busy !== null} onClick={() => void handleBatchDownload()}>
              {busy === 'batch' ? '正在加入…' : `加入所选 ${selectedEntries.size} 项`}
            </button>
          ) : (
            <button className="button primary" type="button" disabled={busy !== null} onClick={() => void handleDownload()}>
              {busy === 'download' ? '正在创建…' : '开始下载'}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
