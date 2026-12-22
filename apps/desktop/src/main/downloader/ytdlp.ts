import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MediaVariant,
  QualityPreference,
  ResolvedMedia,
  ResolvedPlaylist,
  ResolvedPlaylistEntry,
  TaskProgress,
  isHttpUrl,
} from '@downloader/shared';
import { findFfmpeg, findYtDlp } from './binaries';
import { normalizeRequestHeaders } from '@downloader/shared';
import { cookiesFromHeader } from './cookie-utils';
import { redactSensitiveText } from './http';

interface YtDlpFormat {
  format_id?: string;
  height?: number;
  width?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  format_note?: string;
  filesize?: number;
  filesize_approx?: number;
  tbr?: number;
}

interface YtDlpInfo {
  id?: string;
  url?: string;
  title?: string;
  webpage_url?: string;
  original_url?: string;
  duration?: number;
  formats?: YtDlpFormat[];
  entries?: YtDlpInfo[];
  playlist_count?: number;
}

export const MAX_PLAYLIST_ENTRIES = 100;

export class YtDlpUnavailableError extends Error {
  constructor() {
    super('未找到 yt-dlp，请重新安装应用或先运行 npm run fetch:yt-dlp');
    this.name = 'YtDlpUnavailableError';
  }
}

export class YtDlpExecutionError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message);
    this.name = 'YtDlpExecutionError';
  }
}

function executionDetail(stderr: string, stdout: string): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes('DOWNLOADER_PROGRESS:'))
    .filter((line) => /ERROR|WARNING|Unsupported|HTTP Error|Unable to|failed|Invalid|Sign in|Private|removed|unavailable/i.test(line));
  const meaningful = lines.length > 0
    ? lines.slice(-10)
    : `${stderr}\n${stdout}`.split(/\r?\n/).filter(Boolean).slice(-8);
  return redactSensitiveText(meaningful.join('\n'), 2400);
}

function friendlyYtDlpError(output: string): string {
  if (/Unsupported URL/i.test(output)) {
    return 'yt-dlp 不支持该页面，可改为提交嗅探到的 m3u8 或 MP4 地址';
  }
  if (/Sign in to confirm you[’']?re not a bot|not a bot/i.test(output)) {
    return '网站要求机器人校验。请在当前浏览器登录后使用扩展导入当前网站 Cookie，再重试；若仍失败，请更新 yt-dlp 内核或稍后再试';
  }
  if (/Sign in|cookies|login|account/i.test(output)) {
    return '该视频需要账号权限，请先在浏览器登录并重新嗅探，或导入 Cookie';
  }
  if (/403|Forbidden/i.test(output)) {
    return '视频地址返回 403，请回到原网页重新打开视频后再试';
  }
  if (/404|Not Found|Video unavailable/i.test(output)) {
    return '视频不存在、已删除或当前地区不可用';
  }
  if (/timed out|Network is unreachable|Connection refused|Temporary failure/i.test(output)) {
    return '连接视频服务超时，请检查网络后重试';
  }
  if (/No space left/i.test(output)) return '磁盘空间不足，请清理后重试';
  if (/Requested format is not available/i.test(output)) {
    return '没有找到可下载的音视频格式，请重新导入 Cookie、更新 yt-dlp 内核或稍后重试';
  }
  if (/challenge solving failed|challenge solver|supported JavaScript runtime/i.test(output)) {
    return 'YouTube 视频校验组件未能运行，请重启应用后重试；若仍失败，请更新 yt-dlp 内核';
  }
  return '解析或下载失败，请确认链接可访问后重试，或更新 yt-dlp';
}

function baseArguments(headers: Record<string, string>, proxyUrl?: string): string[] {
  const args = [
    ...(process.env.DOWNLOADER_DEBUG_YTDLP === '1' ? [] : ['--no-warnings']),
    '--js-runtimes', `node:${process.execPath}`,
    '--socket-timeout', '15', '--retries', '2',
    ...(proxyUrl ? ['--proxy', proxyUrl] : []),
  ];
  const ffmpegPath = findFfmpeg();
  if (ffmpegPath) args.push('--ffmpeg-location', ffmpegPath);
  for (const [name, value] of Object.entries(headers)) {
    if (name === 'referer') args.push('--referer', value);
    else if (name === 'user-agent') args.push('--user-agent', value);
    else if (name === 'cookie') continue;
    else args.push('--add-header', `${name}:${value}`);
  }
  return args;
}

async function prepareCookieFile(options: {
  pageUrl: string;
  cookieUrl?: string;
  headers: Record<string, string>;
  cookieFileContent?: string;
  workDirectory?: string;
}): Promise<{ path?: string; cleanup: () => Promise<void> }> {
  const content = options.headers.cookie
    ? cookiesFromHeader(options.cookieUrl || options.pageUrl, options.headers.cookie)
    : options.cookieFileContent;
  if (!content) return { cleanup: async () => undefined };

  const temporaryRoot = !options.workDirectory;
  const directory = options.workDirectory
    ? path.join(options.workDirectory, '.cookie-secrets')
    : await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-cookies-'));
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const cookiePath = path.join(directory, 'cookies.txt');
  await fsp.writeFile(cookiePath, content, { mode: 0o600 });
  await fsp.chmod(cookiePath, 0o600).catch(() => undefined);

  return {
    path: cookiePath,
    cleanup: async () => {
      await fsp.rm(temporaryRoot ? directory : cookiePath, { force: true }).catch(() => undefined);
      if (!temporaryRoot) await fsp.rmdir(directory).catch(() => undefined);
    },
  };
}

async function runYtDlp(
  args: string[],
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onStdoutLine?: (line: string) => void;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const executable = findYtDlp();
  if (!executable) throw new YtDlpUnavailableError();

  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let stdout = '';
    let stderr = '';
    let stdoutBuffer = '';
    let settled = false;
    const timeout = setTimeout(() => abort(), options.timeoutMs ?? 45_000);

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };

    const abort = (): void => {
      if (process.platform === 'win32') child.kill();
      else child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout = `${stdout}${text}`.slice(-30_000_000);
      if (options.onStdoutLine) {
        stdoutBuffer += text;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || '';
        for (const line of lines) options.onStdoutLine(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-12_000);
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => {
      if (options.signal?.aborted) {
        finish(() => reject(new DOMException('Aborted', 'AbortError')));
        return;
      }
      if (code === 0) {
        if (process.env.DOWNLOADER_DEBUG_YTDLP === '1' && stderr.trim()) {
          console.error('[yt-dlp-debug] stderr', stderr.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split('?')[0] || url).slice(-8000));
        }
        finish(() => resolve({ stdout, stderr }));
      }
      else {
        if (process.env.DOWNLOADER_DEBUG_YTDLP === '1') {
          console.error('[yt-dlp-debug]', stderr.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split('?')[0] || url).slice(-5000));
        }
        finish(() => reject(new YtDlpExecutionError(
          friendlyYtDlpError(`${stderr}\n${stdout}`),
          executionDetail(stderr, stdout),
        )));
      }
    });

    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
  });
}

function qualitySelector(quality: QualityPreference): string {
  switch (quality) {
    case '1080p':
      return 'bv*[height<=1080]+ba/b[height<=1080]';
    case '720p':
      return 'bv*[height<=720]+ba/b[height<=720]';
    case 'mp4':
      return 'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*[vcodec^=avc1]+ba/b';
    case 'audio':
      return 'ba/b';
    case 'best':
    default:
      return 'bv*+ba/b';
  }
}

export async function resolveWithYtDlp(options: {
  pageUrl: string;
  cookieUrl?: string;
  pageTitle?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  cookieFileContent?: string;
  signal?: AbortSignal;
}): Promise<ResolvedMedia> {
  const headers = normalizeRequestHeaders(options.headers);
  const cookieFile = await prepareCookieFile({
    pageUrl: options.pageUrl,
    cookieUrl: options.cookieUrl,
    headers,
    cookieFileContent: options.cookieFileContent,
  });
  const { stdout, stderr } = await runYtDlp(
    [
      ...baseArguments(headers, options.proxyUrl),
      ...(cookieFile.path ? ['--cookies', cookieFile.path] : []),
      '--dump-single-json',
      '--ignore-no-formats-error',
      '--no-playlist',
      options.pageUrl,
    ],
    { signal: options.signal, timeoutMs: 45_000 },
  ).finally(cookieFile.cleanup);
  let info: YtDlpInfo;
  try {
    info = JSON.parse(stdout) as YtDlpInfo;
  } catch {
    throw new Error('无法解析视频信息，请更新 yt-dlp 后重试');
  }
  if (process.env.DOWNLOADER_DEBUG_YTDLP === '1') {
    console.error('[yt-dlp-debug] formats', (info.formats || []).map((format) => ({
      id: format.format_id,
      height: format.height,
      vcodec: format.vcodec,
      acodec: format.acodec,
    })));
  }
  const variants = new Map<number, MediaVariant>();
  let hasAudio = false;

  for (const format of info.formats || []) {
    if (format.acodec && format.acodec !== 'none') hasAudio = true;
    if (!format.height || format.vcodec === 'none') continue;
    if (variants.has(format.height)) continue;
    variants.set(format.height, {
      id: String(format.format_id || format.height),
      label: `${format.height}p${format.fps && format.fps > 30 ? ` ${Math.round(format.fps)}fps` : ''}`,
      height: format.height,
      width: format.width,
      bandwidth: format.tbr ? Math.round(format.tbr * 1000) : undefined,
    });
  }

  if (variants.size === 0 && hasAudio) {
    variants.set(0, { id: 'audio', label: '仅音频', isAudioOnly: true });
  }
  if (variants.size === 0) {
    if (/challenge solving failed|challenge solver|supported JavaScript runtime/i.test(stderr)) {
      throw new Error('YouTube 视频校验组件未能运行，请重启应用后重试；若仍失败，请更新 yt-dlp 内核');
    }
    throw new Error('没有找到可下载的音视频格式。请重新导入当前网站 Cookie，播放原视频后重试，或更新 yt-dlp 内核');
  }

  return {
    title: info.title || options.pageTitle || '视频',
    pageUrl: info.webpage_url || options.pageUrl,
    mediaType: 'page',
    duration: info.duration,
    variants: [...variants.values()].sort((left, right) => (left.height || 0) - (right.height || 0)),
    engine: 'yt-dlp',
  };
}

export function parsePlaylistInfo(info: YtDlpInfo, pageUrl: string): ResolvedPlaylist {
  if (!Array.isArray(info.entries)) throw new Error('该链接没有可展开的播放列表');
  const entries: ResolvedPlaylistEntry[] = [];

  info.entries.forEach((entry, position) => {
    if (!entry || (!entry.id && !entry.url && !entry.webpage_url && !entry.original_url)) return;
    const possibleUrl = entry.webpage_url || entry.original_url || entry.url;
    entries.push({
      index: position + 1,
      title: entry.title || `第 ${position + 1} 项`,
      webpageUrl: possibleUrl && isHttpUrl(possibleUrl) ? possibleUrl : undefined,
      duration: typeof entry.duration === 'number' && Number.isFinite(entry.duration)
        ? entry.duration
        : undefined,
    });
  });

  if (entries.length === 0) throw new Error('播放列表中没有可下载的视频条目');
  const totalCount = typeof info.playlist_count === 'number' ? info.playlist_count : undefined;
  return {
    title: info.title || '播放列表',
    pageUrl: info.webpage_url || pageUrl,
    entries,
    truncated: totalCount !== undefined
      ? totalCount > entries.length
      : entries.length >= MAX_PLAYLIST_ENTRIES,
  };
}

export async function resolvePlaylistWithYtDlp(options: {
  pageUrl: string;
  cookieUrl?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  cookieFileContent?: string;
  signal?: AbortSignal;
}): Promise<ResolvedPlaylist> {
  const headers = normalizeRequestHeaders(options.headers);
  const cookieFile = await prepareCookieFile({
    pageUrl: options.pageUrl,
    cookieUrl: options.cookieUrl,
    headers,
    cookieFileContent: options.cookieFileContent,
  });
  const { stdout } = await runYtDlp(
    [
      ...baseArguments(headers, options.proxyUrl),
      ...(cookieFile.path ? ['--cookies', cookieFile.path] : []),
      '--flat-playlist',
      '--dump-single-json',
      '--yes-playlist',
      '--playlist-end',
      String(MAX_PLAYLIST_ENTRIES),
      options.pageUrl,
    ],
    { signal: options.signal, timeoutMs: 90_000 },
  ).finally(cookieFile.cleanup);

  try {
    return parsePlaylistInfo(JSON.parse(stdout) as YtDlpInfo, options.pageUrl);
  } catch (error) {
    if (error instanceof Error && error.message.includes('播放列表')) throw error;
    throw new Error('无法解析播放列表，请更新 yt-dlp 后重试');
  }
}

export function playlistSelectionArguments(playlistIndex: number | undefined): string[] {
  if (playlistIndex === undefined) return ['--no-playlist'];
  if (!Number.isInteger(playlistIndex) || playlistIndex < 1 || playlistIndex > 10_000) {
    throw new Error('播放列表条目序号无效');
  }
  return ['--yes-playlist', '--playlist-items', String(playlistIndex)];
}

function parseProgressLine(line: string): TaskProgress | undefined {
  const marker = 'DOWNLOADER_PROGRESS:';
  const index = line.indexOf(marker);
  if (index < 0) return undefined;
  const values = line.slice(index + marker.length).trim().split('|');
  if (values.length < 5) return undefined;
  const numberValue = (value: string | undefined): number | undefined => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  const downloadedBytes = numberValue(values[0]);
  if (downloadedBytes === undefined) return undefined;
  return {
    downloadedBytes,
    totalBytes: numberValue(values[1]) || numberValue(values[2]),
    speedBytesPerSecond: numberValue(values[3]),
    etaSeconds: numberValue(values[4]),
  };
}

export async function downloadWithYtDlp(options: {
  pageUrl: string;
  cookieUrl?: string;
  quality: QualityPreference;
  downloadSubtitles?: boolean;
  playlistIndex?: number;
  workDirectory: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  cookieFileContent?: string;
  signal?: AbortSignal;
  onProgress?: (progress: TaskProgress) => void;
}): Promise<string> {
  const headers = normalizeRequestHeaders(options.headers);
  await fsp.mkdir(options.workDirectory, { recursive: true });
  const cookieFile = await prepareCookieFile({
    pageUrl: options.pageUrl,
    cookieUrl: options.cookieUrl,
    headers,
    cookieFileContent: options.cookieFileContent,
    workDirectory: options.workDirectory,
  });
  const outputTemplate = path.join(options.workDirectory, 'media.%(ext)s');
  const args = [
    ...baseArguments(headers, options.proxyUrl),
    ...(cookieFile.path ? ['--cookies', cookieFile.path] : []),
    ...playlistSelectionArguments(options.playlistIndex),
    '--newline',
    '--continue',
    '--format',
    qualitySelector(options.quality),
    '--output',
    outputTemplate,
    '--merge-output-format',
    options.quality === 'mp4' ? 'mp4' : 'mkv',
    '--progress-template',
    'download:DOWNLOADER_PROGRESS:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
  ];
  if (options.quality === 'audio') {
    args.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0');
  } else if (options.downloadSubtitles) {
    args.push(
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      'zh.*,en.*',
      '--convert-subs',
      'srt',
      '--embed-subs',
    );
  }
  args.push(options.pageUrl);

  await runYtDlp(args, {
    signal: options.signal,
    timeoutMs: 6 * 60 * 60_000,
    onStdoutLine: (line) => {
      const progress = parseProgressLine(line);
      if (progress) options.onProgress?.(progress);
    },
  }).finally(cookieFile.cleanup);

  const files = await fsp.readdir(options.workDirectory);
  const candidates = files
    .filter((file) => !/\.(part|ytdl|json|temp)$/i.test(file) && !file.startsWith('.'))
    .map((file) => path.join(options.workDirectory, file));
  const withStats = await Promise.all(
    candidates.map(async (file) => ({ file, stat: await fsp.stat(file) })),
  );
  withStats.sort((left, right) => right.stat.size - left.stat.size);
  const result = withStats[0]?.file;
  if (!result) throw new Error('下载完成但未找到媒体文件，请重试');
  return result;
}
