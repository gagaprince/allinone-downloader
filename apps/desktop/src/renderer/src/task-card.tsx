import { useState } from 'react';
import type { DownloadTask } from '@downloader/shared';

export const STATUS_LABELS: Record<DownloadTask['status'], string> = {
  queued: '等待中',
  resolving: '解析中',
  downloading: '下载中',
  merging: '合并中',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
  paused: '已暂停',
};

export const ACTIVE_TASK_STATUSES = new Set<DownloadTask['status']>([
  'queued',
  'resolving',
  'downloading',
  'merging',
]);

export function isTaskDeletable(task: DownloadTask): boolean {
  return !ACTIVE_TASK_STATUSES.has(task.status);
}

export function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatSpeed(bytesPerSecond: number | undefined): string {
  return bytesPerSecond && bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : '';
}

function formatEta(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return '';
  if (seconds < 60) return `剩余 ${seconds} 秒`;
  return `剩余 ${Math.ceil(seconds / 60)} 分钟`;
}

function CopyLinkButton({ value, onCopy }: { value: string; onCopy: (value: string) => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="link-copy"
      onClick={() => {
        onCopy(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

export function TaskCard(props: {
  task: DownloadTask;
  selected: boolean;
  selectable: boolean;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onOpen: (id: string) => void;
  onShow: (id: string) => void;
  onToggleSelected: (id: string) => void;
  onDelete: (id: string) => void;
  onCopy: (value: string) => void;
}) {
  const { task } = props;
  const active = ACTIVE_TASK_STATUSES.has(task.status);
  const progress = task.progress;
  const percent = progress.totalBytes
    ? Math.min(100, Math.max(0, (progress.downloadedBytes / progress.totalBytes) * 100))
    : undefined;
  const engineLabel = task.engine === 'generic'
    ? '内置 HLS / MP4 下载器'
    : task.engine === 'yt-dlp'
      ? 'yt-dlp 页面解析'
      : task.mediaUrl && (task.mediaType === 'hls' || task.mediaType === 'mp4')
        ? '内置媒体下载器'
        : task.mediaType === 'page'
          ? 'yt-dlp 页面解析'
          : '等待选择解析引擎';

  return (
    <article className={`task-card status-${task.status}`}>
      <div className="task-topline">
        <div className="task-leading">
          <input
            type="checkbox"
            checked={props.selected}
            disabled={!props.selectable}
            aria-label={`选择任务：${task.pageTitle}`}
            onChange={() => props.onToggleSelected(task.id)}
          />
          <div className="task-title-block">
            <h3 title={task.pageTitle}>{task.pageTitle}</h3>
            <span className="task-engine">{engineLabel}</span>
          </div>
        </div>
        <span className={`status-pill status-${task.status}`}>{STATUS_LABELS[task.status]}</span>
      </div>

      <div className="task-links">
        <div className="task-link-row">
          <span className="task-link-label">原始页面</span>
          <span className="task-link-value">{task.sourcePageUrl}</span>
          <CopyLinkButton value={task.sourcePageUrl} onCopy={props.onCopy} />
        </div>
        {task.mediaUrl ? (
          <div className="task-link-row">
            <span className="task-link-label">资源地址</span>
            <span className="task-link-value">{task.mediaUrl}</span>
            <CopyLinkButton value={task.mediaUrl} onCopy={props.onCopy} />
          </div>
        ) : (
          <div className="task-link-row">
            <span className="task-link-label">资源地址</span>
            <span className="task-link-value">未单独提供，由下载内核根据原始页面解析</span>
          </div>
        )}
        <div className="task-link-row">
          <span className="task-link-label">保存目录</span>
          <span className="task-link-value">{task.outputDirectory}</span>
        </div>
      </div>

      {(active || task.status === 'paused') && (
        <div className="progress-area">
          <div className="progress-track">
            <div
              className={`progress-fill ${percent === undefined && task.status === 'downloading' ? 'indeterminate' : ''}`}
              style={{ width: percent === undefined ? (task.status === 'merging' ? '92%' : '38%') : `${percent}%` }}
            />
          </div>
          <div className="progress-meta">
            <span>
              {percent !== undefined ? `${percent.toFixed(1)}%` : formatBytes(progress.downloadedBytes)}
              {progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : ''}
              {progress.segmentsTotal ? ` · ${progress.segmentsCompleted || 0}/${progress.segmentsTotal} 分片` : ''}
            </span>
            <span>{[formatSpeed(progress.speedBytesPerSecond), formatEta(progress.etaSeconds)].filter(Boolean).join(' · ')}</span>
          </div>
        </div>
      )}

      {task.error && (
        <div className="task-error">
          <strong>失败原因：</strong>{task.error}
          {task.errorDetail && (
            <details className="error-details">
              <summary>查看技术详情</summary>
              <pre>{task.errorDetail}</pre>
            </details>
          )}
        </div>
      )}
      {task.filePath && <div className="task-file"><strong>文件：</strong>{task.filePath}</div>}

      <div className="task-actions">
        {active && (
          <>
            <button className="button subtle small" onClick={() => props.onPause(task.id)}>暂停</button>
            <button className="button subtle small" onClick={() => props.onCancel(task.id)}>取消任务</button>
          </>
        )}
        {task.status === 'paused' && (
          <>
            <button className="button primary small" onClick={() => props.onResume(task.id)}>继续下载</button>
            <button className="button subtle small" onClick={() => props.onCancel(task.id)}>取消并清理</button>
          </>
        )}
        {(task.status === 'failed' || task.status === 'canceled') && (
          <button className="button subtle small" onClick={() => props.onRetry(task.id)}>重试</button>
        )}
        {task.status === 'completed' && (
          <>
            <button className="button primary small" onClick={() => props.onOpen(task.id)}>打开文件</button>
            <button className="button subtle small" onClick={() => props.onShow(task.id)}>在文件夹中显示</button>
          </>
        )}
        <button
          type="button"
          className="button danger-ghost small"
          onClick={() => props.onDelete(task.id)}
          disabled={!props.selectable}
          title={props.selectable ? '删除这条任务' : '请先取消活动任务，再删除记录'}
        >
          删除
        </button>
      </div>
    </article>
  );
}
