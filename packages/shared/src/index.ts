import type { LiveApi } from './live';

export * from './live';

export const PROTOCOL_VERSION = 1;
export const NATIVE_HOST_NAME = 'com.universaldownloader.host';
export const EXTENSION_ID = 'gimobkpapdibobcgpmnofhkiampodplg';
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

export type MediaType = 'page' | 'mp4' | 'hls' | 'unknown';
export type QualityPreference = 'best' | '1080p' | '720p' | 'mp4' | 'audio';
export type TaskStatus =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'merging'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'paused';

export interface CreateTaskInput {
  schemaVersion?: 1;
  sourcePageUrl: string;
  pageTitle?: string;
  mediaUrl?: string;
  mediaType?: MediaType;
  requestHeaders?: Record<string, string>;
  preferredQuality?: QualityPreference;
  downloadSubtitles?: boolean;
  playlistIndex?: number;
  outputDirectory?: string;
}

export interface MediaVariant {
  id: string;
  label: string;
  height?: number;
  width?: number;
  bandwidth?: number;
  isAudioOnly?: boolean;
}

export interface ResolvedMedia {
  title: string;
  pageUrl: string;
  mediaUrl?: string;
  mediaType: MediaType;
  duration?: number;
  variants: MediaVariant[];
  engine: 'yt-dlp' | 'generic';
}

export interface ResolvedPlaylistEntry {
  index: number;
  title: string;
  webpageUrl?: string;
  duration?: number;
}

export interface ResolvedPlaylist {
  title: string;
  pageUrl: string;
  entries: ResolvedPlaylistEntry[];
  truncated: boolean;
}

export interface TaskProgress {
  downloadedBytes: number;
  totalBytes?: number;
  speedBytesPerSecond?: number;
  etaSeconds?: number;
  segmentsCompleted?: number;
  segmentsTotal?: number;
}

export interface DownloadTask {
  id: string;
  sourcePageUrl: string;
  pageTitle: string;
  mediaUrl?: string;
  mediaType: MediaType;
  requestHeaders: Record<string, string>;
  preferredQuality: QualityPreference;
  downloadSubtitles?: boolean;
  playlistIndex?: number;
  outputDirectory: string;
  status: TaskStatus;
  progress: TaskProgress;
  error?: string;
  errorDetail?: string;
  engine?: 'yt-dlp' | 'generic';
  filePath?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedDownloadFile {
  taskId: string;
  title: string;
  path: string;
  directory: string;
  size?: number;
  exists: boolean;
  updatedAt: string;
}

export interface FileMoveResult {
  tasks: DownloadTask[];
  movedCount: number;
  failures: string[];
}

export type DirectoryPurpose = 'default' | 'task' | 'move';

export interface TaskEvent {
  type: 'task-updated';
  task: DownloadTask;
}

export interface PairingInfo {
  ok: true;
  protocolVersion: number;
  port: number;
  token: string;
}

export interface NativeHostRequest {
  type: 'PING' | 'PAIR';
  protocolVersion?: number;
}

export interface NativeHostError {
  ok: false;
  code: 'NOT_RUNNING' | 'UNSUPPORTED_VERSION' | 'INVALID_ORIGIN' | 'INTERNAL';
  message: string;
}

export interface PublicSettings {
  outputDirectory: string;
  lastTaskOutputDirectory: string;
  lastLiveOutputDirectory: string;
  authorizedDirectories: string[];
  preferredQuality: QualityPreference;
  maxConcurrentDownloads: number;
  proxyUrl: string;
}

export interface AppInfo {
  version: string;
  platform: string;
  extensionId: string;
  userDataDirectory: string;
  ytDlpAvailable: boolean;
  ffmpegAvailable: boolean;
  cookieConfigured: boolean;
  nativeManifestPath: string;
  edgeNativeManifestPath: string;
}

export interface DesktopSnapshot {
  settings: PublicSettings;
  tasks: DownloadTask[];
  appInfo: AppInfo;
}

export interface SettingsPatch {
  outputDirectory?: string;
  preferredQuality?: QualityPreference;
  proxyUrl?: string;
}

export interface YtDlpUpdateStatus {
  currentVersion?: string;
  latestVersion: string;
  updateAvailable: boolean;
}

export interface BrowserCookie {
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expirationDate?: number;
  name: string;
  value: string;
}

export interface DesktopApi extends LiveApi {
  getSnapshot(): Promise<DesktopSnapshot>;
  preview(input: CreateTaskInput): Promise<ResolvedMedia>;
  previewPlaylist(input: CreateTaskInput): Promise<ResolvedPlaylist>;
  createTask(input: CreateTaskInput): Promise<DownloadTask>;
  createTasks(inputs: CreateTaskInput[]): Promise<DownloadTask[]>;
  pauseTask(id: string): Promise<DownloadTask>;
  resumeTask(id: string): Promise<DownloadTask>;
  cancelTask(id: string): Promise<DownloadTask>;
  retryTask(id: string): Promise<DownloadTask>;
  deleteTasks(ids: string[], deleteFiles: boolean): Promise<DownloadTask[]>;
  clearCompletedTasks(deleteFiles?: boolean): Promise<DownloadTask[]>;
  chooseDirectory(purpose?: DirectoryPurpose): Promise<string | null>;
  listManagedFiles(): Promise<ManagedDownloadFile[]>;
  moveTaskFiles(ids: string[], destinationDirectory: string): Promise<FileMoveResult>;
  updateSettings(patch: SettingsPatch): Promise<PublicSettings>;
  importCookies(): Promise<number | null>;
  checkYtDlpUpdate(): Promise<YtDlpUpdateStatus>;
  updateYtDlp(): Promise<YtDlpUpdateStatus>;
  openTaskFile(id: string): Promise<void>;
  showTaskInFolder(id: string): Promise<void>;
  installNativeHost(): Promise<string>;
  onTaskUpdated(listener: (task: DownloadTask) => void): () => void;
  onCookiesUpdated(listener: () => void): () => void;
}

const ALLOWED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'authorization',
  'cookie',
  'origin',
  'referer',
  'user-agent',
]);

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeRequestHeaders(
  input: Record<string, string> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!input || typeof input !== 'object') return headers;

  let totalLength = 0;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.trim().toLowerCase();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!ALLOWED_REQUEST_HEADERS.has(name) || !value) continue;
    if (/[\r\n\0]/.test(value) || value.length > 8192) continue;
    totalLength += name.length + value.length;
    if (totalLength > 24_576) break;
    headers[name] = value;
  }
  return headers;
}

export function cookiesToNetscape(cookies: BrowserCookie[]): string {
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Imported from the browser at the user\'s request.',
  ];

  for (const cookie of cookies) {
    if (
      !cookie.domain ||
      !cookie.name ||
      /[\t\r\n\0]/.test(cookie.domain) ||
      /[\t\r\n\0]/.test(cookie.path) ||
      /[\t\r\n\0]/.test(cookie.name) ||
      /[\t\r\n\0]/.test(cookie.value)
    ) {
      continue;
    }
    const bareDomain = cookie.domain.replace(/^\./, '');
    const domain = !cookie.hostOnly ? `.${bareDomain}` : bareDomain;
    const prefix = cookie.httpOnly ? '#HttpOnly_' : '';
    const expiresAt = cookie.expirationDate && cookie.expirationDate > 0
      ? Math.floor(cookie.expirationDate)
      : 0;
    lines.push([
      `${prefix}${domain}`,
      cookie.hostOnly ? 'FALSE' : 'TRUE',
      cookie.path || '/',
      cookie.secure ? 'TRUE' : 'FALSE',
      String(expiresAt),
      cookie.name,
      cookie.value,
    ].join('\t'));
  }

  return `${lines.join('\n')}\n`;
}

export function detectMediaType(url: string, contentType?: string): MediaType {
  const type = contentType?.toLowerCase() ?? '';
  const pathname = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();

  if (pathname.endsWith('.m3u8') || type.includes('mpegurl')) return 'hls';
  if (
    pathname.endsWith('.mp4') ||
    pathname.endsWith('.m4v') ||
    pathname.endsWith('.webm') ||
    type.includes('video/mp4') ||
    type.includes('video/webm')
  ) {
    return 'mp4';
  }
  return 'unknown';
}

export function sanitizeFileName(input: string, fallback = 'video'): string {
  const normalized = input
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  const withoutTraversal = normalized.replace(/\.\./g, '_');
  const limited = Array.from(withoutTraversal).slice(0, 120).join('').trim();
  const result = limited || fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(result)) {
    return `_${result}`;
  }
  return result;
}

export function qualityHeight(quality: QualityPreference): number | undefined {
  if (quality === '1080p') return 1080;
  if (quality === '720p') return 720;
  return undefined;
}
