import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CreateTaskInput,
  DownloadTask,
  MediaType,
  ResolvedMedia,
  ResolvedPlaylist,
  TaskProgress,
  isHttpUrl,
  normalizeRequestHeaders,
  sanitizeFileName,
} from '@downloader/shared';
import { SettingsStore } from './settings';
import { readJsonFile, writeJsonFileAtomic } from './storage';
import { ProgressTracker } from './downloader/progress';
import { downloadToFile, fetchWithRetry, redactSensitiveText, safeHttpError } from './downloader/http';
import type { RequestHeadersSource } from './downloader/http';
import {
  fetchHlsPlaylist,
  resolveHls,
  downloadHlsRendition,
  downloadHlsSubtitle,
  type HlsPlaylist,
} from './downloader/hls';
import { extractAudioToM4a, mergeHlsMedia } from './downloader/ffmpeg';
import {
  downloadWithYtDlp,
  resolvePlaylistWithYtDlp,
  resolveWithYtDlp,
  YtDlpExecutionError,
} from './downloader/ytdlp';
import { cookieHeaderForUrl, publicTask, redactTaskForStorage } from './downloader/cookie-utils';
import { detectMediaType } from '@downloader/shared';

const ACTIVE_STATUSES = new Set(['resolving', 'downloading', 'merging']);

interface TaskFile {
  tasks: DownloadTask[];
}

export interface CookieVaultReader {
  read(): Promise<string | undefined>;
}

export function uniqueFilePath(directory: string, fileName: string): string {
  const extension = path.extname(fileName);
  const stem = fileName.slice(0, -extension.length) || fileName;
  let candidate = path.join(directory, `${stem}${extension}`);
  let index = 2;
  while (true) {
    try {
      // eslint-disable-next-line no-sync
      fs.accessSync(candidate);
      candidate = path.join(directory, `${stem} (${index})${extension}`);
      index += 1;
    } catch {
      return candidate;
    }
  }
}

async function moveToFinalPath(source: string, destination: string): Promise<void> {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fsp.rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fsp.copyFile(source, destination);
    await fsp.rm(source, { force: true });
  }
}

async function probeMediaType(url: string, headers: RequestHeadersSource): Promise<MediaType> {
  const fromUrl = detectMediaType(url);
  if (fromUrl !== 'unknown') return fromUrl;
  try {
    const response = await fetchWithRetry(url, {
      method: 'HEAD',
      headers,
      retries: 0,
      timeoutMs: 8000,
    });
    const detected = detectMediaType(url, response.headers.get('content-type') || undefined);
    await response.body?.cancel().catch(() => undefined);
    if (detected !== 'unknown') return detected;
  } catch {
    // Fall through to a small range request for servers that reject HEAD.
  }

  try {
    const response = await fetchWithRetry(url, {
      headers: { ...headers, range: 'bytes=0-2047' },
      retries: 0,
      timeoutMs: 8000,
    });
    const detected = detectMediaType(url, response.headers.get('content-type') || undefined);
    const text = (await response.text()).slice(0, 2048);
    await response.body?.cancel().catch(() => undefined);
    if (text.includes('#EXTM3U')) return 'hls';
    return detected;
  } catch {
    return 'unknown';
  }
}

export class TaskManager {
  private tasks: DownloadTask[] = [];
  private controllers = new Map<string, AbortController>();
  private runs = new Map<string, Promise<void>>();
  private activeCount = 0;
  private persistTimer: NodeJS.Timeout | undefined;
  private paused = false;
  private pauseRequests = new Set<string>();
  private deleting = new Set<string>();

  constructor(
    private readonly tasksFilePath: string,
    private readonly settings: SettingsStore,
    private readonly onUpdate: (task: DownloadTask) => void,
    private readonly cookieVault?: CookieVaultReader,
  ) {}

  async initialize(): Promise<void> {
    const stored = await readJsonFile<TaskFile>(this.tasksFilePath);
    this.tasks = Array.isArray(stored?.tasks) ? stored.tasks : [];
    let changed = false;
    for (const task of this.tasks) {
      if (task.requestHeaders && (task.requestHeaders.cookie || task.requestHeaders.authorization)) {
        task.requestHeaders = redactTaskForStorage(task).requestHeaders;
        changed = true;
      }
      if (ACTIVE_STATUSES.has(task.status) || task.status === 'queued') {
        task.status = 'failed';
        task.error = '应用上次退出时任务中断，可点击重试';
        task.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) await this.persistNow();
  }

  list(): DownloadTask[] {
    return [...this.tasks]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(publicTask);
  }

  get(id: string): DownloadTask | undefined {
    const task = this.findTask(id);
    return task ? publicTask(task) : undefined;
  }

  async create(input: CreateTaskInput): Promise<DownloadTask> {
    const [task] = await this.createMany([input]);
    if (!task) throw new Error('创建任务失败');
    return task;
  }

  async createMany(inputs: CreateTaskInput[]): Promise<DownloadTask[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('请至少选择一个视频');
    if (inputs.length > 100) throw new Error('每批最多创建 100 个任务');

    const now = new Date().toISOString();
    const tasks = inputs.map((input): DownloadTask => {
      if (!isHttpUrl(input.sourcePageUrl)) throw new Error('页面地址必须是有效的 HTTP(S) URL');
      if (input.mediaUrl && !isHttpUrl(input.mediaUrl)) {
        throw new Error('媒体地址必须是有效的 HTTP(S) URL');
      }
      if (
        input.playlistIndex !== undefined &&
        (!Number.isInteger(input.playlistIndex) || input.playlistIndex < 1 || input.playlistIndex > 10_000)
      ) {
        throw new Error('播放列表条目序号无效');
      }

      const detectedSource = !input.mediaUrl ? detectMediaType(input.sourcePageUrl) : 'unknown';
      const mediaUrl = input.mediaUrl || (detectedSource !== 'unknown' ? input.sourcePageUrl : undefined);
      const requestedType = input.mediaType || 'unknown';
      const mediaType = mediaUrl
        ? requestedType !== 'unknown'
          ? requestedType
          : detectMediaType(mediaUrl)
        : 'page';
      const requestHeaders = normalizeRequestHeaders(input.requestHeaders);
      if (mediaUrl && input.sourcePageUrl !== mediaUrl && !requestHeaders.referer) {
        requestHeaders.referer = input.sourcePageUrl;
      }

      return {
        id: randomUUID(),
        sourcePageUrl: input.sourcePageUrl,
        pageTitle: sanitizeFileName(input.pageTitle || '视频'),
        mediaUrl,
        mediaType,
        requestHeaders,
        preferredQuality: input.preferredQuality || this.settings.value.preferredQuality,
        downloadSubtitles: input.downloadSubtitles === true,
        playlistIndex: input.playlistIndex,
        outputDirectory: this.settings.resolveOutputDirectory(input.outputDirectory),
        status: 'queued',
        progress: { downloadedBytes: 0 },
        createdAt: now,
        updatedAt: now,
      };
    });

    this.tasks.unshift(...tasks);
    if (this.tasks.length > 200) this.tasks = this.tasks.slice(0, 200);
    await this.persistNow();
    for (const task of tasks) this.emit(task);
    this.pump();
    return tasks.map(publicTask);
  }

  async preview(input: CreateTaskInput): Promise<ResolvedMedia> {
    if (!isHttpUrl(input.sourcePageUrl)) throw new Error('请输入有效的视频页面或媒体 URL');
    const headers = normalizeRequestHeaders(input.requestHeaders);
    const mediaHeaders = this.createHeaderSource(headers);
    const mediaUrl = input.mediaUrl || input.sourcePageUrl;
    const mediaType = input.mediaUrl
      ? input.mediaType || detectMediaType(mediaUrl)
      : detectMediaType(input.sourcePageUrl);

    if (mediaType === 'hls') {
      const playlist = await fetchHlsPlaylist(mediaUrl, mediaHeaders);
      const variants = playlist.master
        ? playlist.variants.map((variant) => ({
            id: variant.id,
            label: variant.height ? `${variant.height}p` : `${Math.round(variant.bandwidth / 1000)} kbps`,
            height: variant.height,
            width: variant.width,
            bandwidth: variant.bandwidth,
          }))
        : [{ id: 'direct', label: '原始流' }];
      return {
        title: input.pageTitle || 'HLS 视频',
        pageUrl: input.sourcePageUrl,
        mediaUrl,
        mediaType: 'hls',
        variants,
        engine: 'generic',
      };
    }

    if (mediaType === 'mp4') {
      return {
        title: input.pageTitle || path.basename(new URL(mediaUrl).pathname) || '视频',
        pageUrl: input.sourcePageUrl,
        mediaUrl,
        mediaType: 'mp4',
        variants: [{ id: 'source', label: '原始画质' }],
        engine: 'generic',
      };
    }

    return resolveWithYtDlp({
      pageUrl: input.sourcePageUrl,
      cookieUrl: mediaUrl,
      pageTitle: input.pageTitle,
      headers,
      proxyUrl: this.settings.value.proxyUrl,
      cookieFileContent: headers.cookie ? undefined : await this.cookieVault?.read(),
    });
  }

  async previewPlaylist(input: CreateTaskInput): Promise<ResolvedPlaylist> {
    if (!isHttpUrl(input.sourcePageUrl)) throw new Error('请输入有效的播放列表页面 URL');
    if (input.mediaUrl) throw new Error('请使用播放列表所在的页面地址，而不是媒体流地址');
    const headers = normalizeRequestHeaders(input.requestHeaders);
    return resolvePlaylistWithYtDlp({
      pageUrl: input.sourcePageUrl,
      headers,
      proxyUrl: this.settings.value.proxyUrl,
      cookieFileContent: headers.cookie ? undefined : await this.cookieVault?.read(),
    });
  }

  async cancel(id: string): Promise<DownloadTask> {
    const task = this.findTask(id);
    if (!task) throw new Error('任务不存在');
    if (this.deleting.has(id)) throw new Error('任务正在删除，请稍候');
    const controller = this.controllers.get(id);
    this.pauseRequests.delete(id);
    if (controller && task.status !== 'paused') {
      controller.abort();
    } else if (task.status === 'queued' || task.status === 'paused') {
      this.updateTask(task, { status: 'canceled', error: undefined });
      await this.cleanupWorkDirectory(path.join(task.outputDirectory, '.downloader', task.id));
    }
    return publicTask(task);
  }

  async pause(id: string): Promise<DownloadTask> {
    const task = this.findTask(id);
    if (!task) throw new Error('任务不存在');
    if (this.deleting.has(id)) throw new Error('任务正在删除，请稍候');
    const controller = this.controllers.get(id);
    if (controller) {
      this.pauseRequests.add(id);
      controller.abort();
      return publicTask(task);
    }
    if (task.status === 'queued') {
      this.updateTask(task, { status: 'paused', error: undefined });
      return publicTask(task);
    }
    throw new Error('当前任务不能暂停');
  }

  async resume(id: string): Promise<DownloadTask> {
    return this.retry(id);
  }

  async retry(id: string): Promise<DownloadTask> {
    const task = this.findTask(id);
    if (!task) throw new Error('任务不存在');
    if (this.deleting.has(id)) throw new Error('任务正在删除，请稍候');
    if (task.status !== 'failed' && task.status !== 'canceled' && task.status !== 'paused') {
      throw new Error('只有失败、已取消或已暂停的任务可以重试');
    }
    const previousTotalBytes = task.progress.totalBytes;
    task.status = 'queued';
    task.error = undefined;
    task.filePath = undefined;
    task.errorDetail = undefined;
    task.engine = undefined;
    task.progress = { downloadedBytes: 0, totalBytes: previousTotalBytes };
    task.updatedAt = new Date().toISOString();
    await this.persistNow();
    this.emit(task);
    this.pump();
    return publicTask(task);
  }

  async deleteTasks(ids: string[], deleteFiles: boolean): Promise<DownloadTask[]> {
    if (!Array.isArray(ids)) throw new Error('任务 ID 列表无效');
    if (typeof deleteFiles !== 'boolean') throw new Error('请选择是否同时删除文件');

    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > 200) throw new Error('一次最多删除 200 条任务');
    const tasksToDelete = uniqueIds.map((id) => {
      if (typeof id !== 'string' || !id) throw new Error('任务 ID 无效');
      const task = this.findTask(id);
      if (!task) throw new Error('任务不存在或已被删除');
      if (task.status === 'queued' || ACTIVE_STATUSES.has(task.status)) {
        throw new Error(`任务“${task.pageTitle}”仍在队列中或下载中，请先取消后再删除`);
      }
      if (this.deleting.has(id)) throw new Error(`任务“${task.pageTitle}”正在删除，请稍候`);
      return task;
    });

    for (const task of tasksToDelete) this.deleting.add(task.id);
    const removedIds = new Set<string>();
    const failures: string[] = [];

    try {
      for (const task of tasksToDelete) {
        const running = this.runs.get(task.id);
        if (running) await running;

        try {
          if (deleteFiles) await this.deleteTaskFiles(task);
          this.tasks = this.tasks.filter((item) => item.id !== task.id);
          removedIds.add(task.id);
        } catch (error) {
          const reason = error instanceof Error ? error.message : '未知文件错误';
          failures.push(`“${task.pageTitle}”：${reason}`);
        }
      }

      if (removedIds.size > 0) await this.persistNow();
    } finally {
      for (const task of tasksToDelete) this.deleting.delete(task.id);
    }

    if (failures.length > 0) {
      const prefix = removedIds.size > 0 ? `已删除 ${removedIds.size} 条任务；` : '';
      throw new Error(`${prefix}以下任务的文件未能删除，其任务记录已保留。${failures.join('；')}`);
    }

    return this.list();
  }

  async clearCompleted(deleteFiles = false): Promise<DownloadTask[]> {
    const ids = this.tasks
      .filter((task) => task.status === 'completed')
      .map((task) => task.id);
    if (ids.length === 0) return this.list();
    return this.deleteTasks(ids, deleteFiles);
  }

  async moveCompletedFiles(ids: string[], requestedDirectory: string) {
    if (!Array.isArray(ids) || ids.length === 0) throw new Error('请至少选择一个文件');
    if (typeof requestedDirectory !== 'string' || !requestedDirectory.trim()) {
      throw new Error('请选择目标文件夹');
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > 200) throw new Error('一次最多移动 200 个文件');
    const destinationDirectory = this.settings.resolveOutputDirectory(requestedDirectory);

    const selected = [];
    for (const id of uniqueIds) {
      const task = this.findTask(id);
      if (!task) throw new Error('任务不存在或已被删除');
      if (task.status !== 'completed' || !task.filePath) {
        throw new Error(`“${task.pageTitle}”没有可移动的已完成文件`);
      }
      const filePath = path.resolve(task.filePath);
      if (path.dirname(filePath) !== path.resolve(task.outputDirectory)) {
        throw new Error(`“${task.pageTitle}”的文件位置不受任务记录信任，已停止移动`);
      }
      const stat = await fsp.stat(filePath).catch(() => undefined);
      if (!stat?.isFile()) {
        throw new Error(`“${task.pageTitle}”的文件不存在或已被移走，请刷新文件列表`);
      }
      selected.push({ task, filePath });
    }

    await fsp.mkdir(destinationDirectory, { recursive: true });

    const failures: string[] = [];
    let movedCount = 0;
    for (const { task, filePath } of selected) {
      try {
        if (path.dirname(filePath) === destinationDirectory) {
          movedCount += 1;
          continue;
        }
        const destination = uniqueFilePath(destinationDirectory, path.basename(filePath));
        await moveToFinalPath(filePath, destination);
        task.filePath = destination;
        task.outputDirectory = destinationDirectory;
        task.updatedAt = new Date().toISOString();
        movedCount += 1;
        this.emit(task);
      } catch (error) {
        const reason = error instanceof Error ? error.message : '未知文件错误';
        failures.push(`“${task.pageTitle}”：${reason}`);
      }
    }
    if (movedCount > 0) await this.persistNow();
    return { tasks: this.list(), movedCount, failures };
  }

  async shutdown(): Promise<void> {
    this.paused = true;
    for (const task of this.tasks) {
      if (task.status === 'queued') this.updateTask(task, { status: 'paused', error: undefined });
    }
    for (const [id, controller] of this.controllers) {
      this.pauseRequests.add(id);
      controller.abort();
    }
    const running = Array.from(this.runs.values());
    let timeout: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, 3000);
    });
    await Promise.race([Promise.allSettled(running), timeoutPromise]);
    if (timeout) clearTimeout(timeout);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    await this.persistNow();
  }

  hasPendingWork(): boolean {
    return this.tasks.some((task) =>
      task.status === 'queued' || ACTIVE_STATUSES.has(task.status),
    );
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) this.pump();
  }

  private pump(): void {
    if (this.paused) return;
    const maximum = this.settings.value.maxConcurrentDownloads;
    while (this.activeCount < maximum) {
      const next = this.tasks.find((task) => task.status === 'queued');
      if (!next) break;
      this.activeCount += 1;
      const run = this.run(next)
        .catch(() => undefined)
        .finally(() => {
          this.activeCount -= 1;
          if (this.runs.get(next.id) === run) this.runs.delete(next.id);
          this.pump();
        });
      this.runs.set(next.id, run);
    }
  }

  private findTask(id: string): DownloadTask | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  private async deleteTaskFiles(task: DownloadTask): Promise<void> {
    const outputDirectory = path.resolve(task.outputDirectory);
    const workRoot = path.resolve(outputDirectory, '.downloader');
    const workDirectory = path.resolve(workRoot, task.id);
    if (path.dirname(workDirectory) !== workRoot) {
      throw new Error('任务临时目录无效，为安全起见未删除');
    }

    if (task.filePath) {
      const filePath = path.resolve(task.filePath);
      if (path.dirname(filePath) !== outputDirectory) {
        throw new Error('任务文件不在当前保存目录，为安全起见未删除');
      }
      try {
        await fsp.unlink(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    await fsp.rm(workDirectory, { recursive: true, force: true });
    await fsp.rmdir(workRoot).catch(() => undefined);
  }

  private createHeaderSource(baseHeaders: Record<string, string>): RequestHeadersSource {
    let cookieContent: Promise<string | undefined> | undefined;
    return async (url) => {
      const headers = { ...baseHeaders };
      if (!headers.cookie && this.cookieVault) {
        cookieContent ||= this.cookieVault.read();
        const content = await cookieContent;
        const cookie = content ? cookieHeaderForUrl(content, url) : undefined;
        if (cookie) headers.cookie = cookie;
      }
      return headers;
    };
  }

  private async run(task: DownloadTask): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const signal = controller.signal;
    const workDirectory = path.join(task.outputDirectory, '.downloader', task.id);
    let engine: 'yt-dlp' | 'generic' | undefined;

    try {
      await fsp.mkdir(task.outputDirectory, { recursive: true });
      await fsp.mkdir(workDirectory, { recursive: true });
      this.updateTask(task, { status: 'resolving', error: undefined });
      const headers = this.createHeaderSource(task.requestHeaders);

      let resultingFile: string;
      if (task.mediaUrl && (task.mediaType === 'hls' || task.mediaType === 'mp4')) {
        engine = 'generic';
        resultingFile = await this.downloadGeneric(task, headers, workDirectory, signal);
      } else if (task.mediaUrl && task.mediaType === 'unknown') {
        const detected = await probeMediaType(task.mediaUrl, headers);
        if (detected === 'hls' || detected === 'mp4') task.mediaType = detected;
        if (task.mediaType === 'hls' || task.mediaType === 'mp4') {
          engine = 'generic';
          resultingFile = await this.downloadGeneric(task, headers, workDirectory, signal);
        } else {
          engine = 'yt-dlp';
          resultingFile = await downloadWithYtDlp({
            pageUrl: task.sourcePageUrl,
            cookieUrl: task.mediaUrl,
            quality: task.preferredQuality,
            downloadSubtitles: task.downloadSubtitles,
            playlistIndex: task.playlistIndex,
            headers: task.requestHeaders,
            proxyUrl: this.settings.value.proxyUrl,
            cookieFileContent: task.requestHeaders.cookie ? undefined : await this.cookieVault?.read(),
            workDirectory,
            signal,
            onProgress: (progress) => this.progress(task, progress),
          });
        }
      } else {
        engine = 'yt-dlp';
        resultingFile = await downloadWithYtDlp({
          pageUrl: task.sourcePageUrl,
          cookieUrl: task.mediaUrl,
          quality: task.preferredQuality,
          downloadSubtitles: task.downloadSubtitles,
          playlistIndex: task.playlistIndex,
          headers: task.requestHeaders,
          proxyUrl: this.settings.value.proxyUrl,
          cookieFileContent: task.requestHeaders.cookie ? undefined : await this.cookieVault?.read(),
          workDirectory,
          signal,
          onProgress: (progress) => this.progress(task, progress),
        });
      }

      const extension = path.extname(resultingFile).toLowerCase();
      const allowedExtensions = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4a', '.mp3', '.opus', '.flv']);
      const finalExtension = allowedExtensions.has(extension) ? extension : '.mp4';
      const finalPath = uniqueFilePath(
        task.outputDirectory,
        `${task.pageTitle}${finalExtension}`,
      );
      await moveToFinalPath(resultingFile, finalPath);
      const stat = await fsp.stat(finalPath);
      await this.cleanupWorkDirectory(workDirectory);
      this.updateTask(task, {
        status: 'completed',
        filePath: finalPath,
        error: undefined,
        errorDetail: undefined,
        engine,
        progress: {
          downloadedBytes: stat.size,
          totalBytes: stat.size,
          speedBytesPerSecond: task.progress.speedBytesPerSecond,
          segmentsCompleted: task.progress.segmentsCompleted,
          segmentsTotal: task.progress.segmentsTotal,
        },
      });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        if (this.pauseRequests.delete(task.id)) {
          this.updateTask(task, { status: 'paused', error: undefined });
        } else {
          await this.cleanupWorkDirectory(workDirectory);
          this.updateTask(task, { status: 'canceled', error: undefined });
        }
      } else {
        const message = error instanceof YtDlpExecutionError
          ? error.message
          : task.mediaUrl
            ? safeHttpError(error, task.mediaUrl)
            : error instanceof Error
              ? error.message
              : '下载失败，请重试';
        const detail = error instanceof YtDlpExecutionError
          ? error.detail
          : redactSensitiveText(error instanceof Error ? `${error.name}: ${error.message}` : String(error), 2400);
        this.pauseRequests.delete(task.id);
        this.updateTask(task, {
          status: 'failed',
          error: message,
          errorDetail: detail && detail !== message ? detail : undefined,
          engine,
        });
      }
    } finally {
      if (this.controllers.get(task.id) === controller) this.controllers.delete(task.id);
    }
  }

  private async cleanupWorkDirectory(workDirectory: string): Promise<void> {
    await fsp.rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rmdir(path.dirname(workDirectory)).catch(() => undefined);
  }

  private async downloadGeneric(
    task: DownloadTask,
    headers: RequestHeadersSource,
    workDirectory: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (!task.mediaUrl) throw new Error('缺少媒体地址');

    if (task.mediaType === 'mp4') {
      this.updateTask(task, { status: 'downloading' });
      const tracker = new ProgressTracker();
      const partPath = path.join(workDirectory, 'download.part');
      const result = await downloadToFile(task.mediaUrl, partPath, {
        headers,
        signal,
        expectedBytes: task.progress.totalBytes,
        resume: true,
        onStart: (bytes, total) => {
          tracker.setTotalBytes(total);
          tracker.addBytes(bytes);
          this.progress(task, tracker.snapshot(true));
        },
        onBytes: (bytes, total) => {
          tracker.setTotalBytes(total);
          tracker.addBytes(bytes);
          this.progress(task, tracker.snapshot());
        },
      });
      const extension = result.contentType?.includes('webm') || task.mediaUrl.toLowerCase().includes('.webm')
        ? '.webm'
        : '.mp4';
      const finalDownload = path.join(workDirectory, `downloaded${extension}`);
      await fsp.rename(partPath, finalDownload);
      return finalDownload;
    }

    this.updateTask(task, { status: 'resolving' });
    const selected = await resolveHls(
      task.mediaUrl,
      headers,
      task.preferredQuality,
      signal,
      task.downloadSubtitles === true,
    );
    if (task.preferredQuality === 'audio') {
      const audioPlaylist = selected.audioPlaylist || selected.playlist;
      const totalSegments = audioPlaylist.segments.length;
      const tracker = new ProgressTracker(undefined, totalSegments);
      this.updateTask(task, { status: 'downloading' });
      const audioPath = path.join(workDirectory, 'audio.ts');
      await downloadHlsRendition({
        playlist: audioPlaylist,
        headers,
        destination: audioPath,
        signal,
        progress: tracker,
        onProgress: () => this.progress(task, tracker.snapshot()),
      });
      this.progress(task, tracker.snapshot(true));
      this.updateTask(task, { status: 'merging' });
      const outputPath = path.join(workDirectory, 'merged-audio.m4a');
      await extractAudioToM4a(audioPath, outputPath, signal);
      return outputPath;
    }

    const totalSegments =
      selected.playlist.segments.length + (selected.audioPlaylist?.segments.length || 0);
    const tracker = new ProgressTracker(undefined, totalSegments);
    this.updateTask(task, { status: 'downloading' });
    const videoPath = path.join(workDirectory, 'video.ts');
    await downloadHlsRendition({
      playlist: selected.playlist,
      headers,
      destination: videoPath,
      signal,
      progress: tracker,
      onProgress: () => this.progress(task, tracker.snapshot()),
    });
    if (selected.audioPlaylist) {
      const audioPath = path.join(workDirectory, 'audio.ts');
      await downloadHlsRendition({
        playlist: selected.audioPlaylist,
        headers,
        destination: audioPath,
        signal,
        progress: tracker,
        onProgress: () => this.progress(task, tracker.snapshot()),
      });
    }

    let subtitlePath: string | undefined;
    if (task.downloadSubtitles && selected.subtitlePlaylist) {
      try {
        subtitlePath = path.join(workDirectory, 'subtitle.srt');
        await downloadHlsSubtitle({
          playlist: selected.subtitlePlaylist,
          headers,
          destination: subtitlePath,
          signal,
        });
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        subtitlePath = undefined;
        await fsp.rm(path.join(workDirectory, 'subtitle.srt'), { force: true }).catch(() => undefined);
      }
    }

    this.progress(task, tracker.snapshot(true));
    this.updateTask(task, { status: 'merging' });
    const result = await mergeHlsMedia({
      videoPath,
      audioPath: selected.audioPlaylist ? path.join(workDirectory, 'audio.ts') : undefined,
      subtitlePath,
      outputDirectory: workDirectory,
      outputStem: 'merged',
      signal,
    });
    return result.path;
  }

  private progress(task: DownloadTask, progress: TaskProgress): void {
    task.progress = progress;
    task.updatedAt = new Date().toISOString();
    this.emit(task);
    this.schedulePersist();
  }

  private updateTask(task: DownloadTask, patch: Partial<DownloadTask>): void {
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this.emit(task);
    void this.persistNow();
  }

  private emit(task: DownloadTask): void {
    this.onUpdate(publicTask(task));
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persistNow();
    }, 750);
  }

  private async persistNow(): Promise<void> {
    const tasks = this.tasks.map(redactTaskForStorage);
    await writeJsonFileAtomic(this.tasksFilePath, { tasks } satisfies TaskFile);
  }
}

export function playlistVariantCount(playlist: HlsPlaylist): number {
  return playlist.variants.length;
}
