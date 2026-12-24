import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  CreateLiveSubscriptionInput,
  DeleteLiveSessionsResult,
  LiveEvent,
  LiveSession,
  LiveOutputFile,
  LiveSessionEndReason,
  LiveSnapshot,
  LiveSubscription,
  LiveQuality,
  UpdateLiveSubscriptionInput,
} from '@downloader/shared';
import { sanitizeFileName } from '@downloader/shared';
import { isDirectoryAuthorized, type SettingsStore } from '../settings';
import { redactSensitiveText } from '../downloader/http';
import { runFfmpeg } from '../downloader/ffmpeg';
import { cookieHeaderForUrl } from '../downloader/cookie-utils';
import { LiveStore } from './live-store';
import { LivePlatformRegistry } from './platforms/registry';
import { LivePlatformError, type LivePlatformAdapter } from './platforms/types';
import type { LiveRecorder, LiveRecordResult } from './ffmpeg-live-recorder';

interface CookieReader {
  read(): Promise<string | undefined>;
}

interface LiveManagerOptions {
  checkIntervalMs?: number;
  defaultPollIntervalSec?: number;
  maxConcurrentRecordings?: number;
  maxChecks?: number;
}

const DEFAULT_SEGMENT_DURATION_SEC = 3600;
const LEGACY_DEFAULT_SEGMENT_DURATION_SEC = 1800;

function normalizeSegmentDuration(value: number | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SEGMENT_DURATION_SEC;
  if (parsed === LEGACY_DEFAULT_SEGMENT_DURATION_SEC) return DEFAULT_SEGMENT_DURATION_SEC;
  return Math.min(7200, Math.max(60, parsed));
}

class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly capacity: number) {
    this.available = capacity;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available += 1;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function timestampForFile(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function errorDetails(error: unknown): { code: LiveSubscription['lastErrorCode']; message: string; retryable: boolean } {
  if (error instanceof LivePlatformError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  const message = error instanceof Error ? redactSensitiveText(error.message) : '直播检查失败，请稍后重试';
  if (/ENOSPC|No space left|磁盘空间/i.test(message)) {
    return { code: 'DISK_FULL', message: '磁盘空间不足，请清理后重试', retryable: false };
  }
  if (/FFmpeg|ffmpeg/i.test(message)) {
    return { code: 'FFMPEG_UNAVAILABLE', message, retryable: true };
  }
  return { code: 'INTERNAL_ERROR', message, retryable: true };
}

export class LiveManager {
  private subscriptions: LiveSubscription[] = [];
  private sessions: LiveSession[] = [];
  private readonly checks = new Set<string>();
  private readonly checkWaiters = new Map<string, Set<() => void>>();
  private readonly checkControllers = new Map<string, AbortController>();
  private readonly recordingBySubscription = new Map<string, string>();
  private readonly stopReasons = new Map<string, LiveSessionEndReason>();
  private readonly recordingRuns = new Set<Promise<void>>();
  private readonly platformSemaphores = new Map<string, Semaphore>();
  private readonly checkSemaphore: Semaphore;
  private readonly checkIntervalMs: number;
  private readonly pollIntervalSec: number;
  private readonly maxConcurrentRecordings: number;
  private timer: NodeJS.Timeout | undefined;
  private startupTimer: NodeJS.Timeout | undefined;
  private persistTimer: NodeJS.Timeout | undefined;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly lastProgressPersistAt = new Map<string, number>();
  private initialized = false;
  private shuttingDown = false;

  constructor(
    private readonly store: LiveStore,
    private readonly registry: LivePlatformRegistry,
    private readonly settings: SettingsStore,
    private readonly cookies: CookieReader,
    private readonly recorder: LiveRecorder,
    private readonly onEvent: (event: LiveEvent) => void,
    options: LiveManagerOptions = {},
  ) {
    this.checkIntervalMs = options.checkIntervalMs ?? 10_000;
    this.pollIntervalSec = options.defaultPollIntervalSec ?? 180;
    this.maxConcurrentRecordings = options.maxConcurrentRecordings ?? 3;
    this.checkSemaphore = new Semaphore(options.maxChecks ?? 6);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const [subscriptions, sessions] = await Promise.all([
      this.store.loadSubscriptions(),
      this.store.loadSessions(),
    ]);
    this.sessions = sessions;
    const recoveredAt = nowIso();

    for (const session of this.sessions) {
      if (['starting', 'recording', 'stopping'].includes(session.status)) {
        session.status = 'interrupted';
        session.endReason = 'app-shutdown';
        session.endedAt = recoveredAt;
        session.errorMessage = '应用上次退出时录制尚未正常结束';
      }
    }

    this.subscriptions = subscriptions.map((subscription) => {
      if (!subscription.schemaVersion) subscription.schemaVersion = 1;
      subscription.currentSessionId = undefined;
      subscription.suppressAutoRecordUntilOffline = Boolean(subscription.suppressAutoRecordUntilOffline);
      subscription.consecutiveFailures = Number(subscription.consecutiveFailures) || 0;
      subscription.segmentDurationSec = normalizeSegmentDuration(subscription.segmentDurationSec);
      subscription.state = subscription.monitorEnabled ? 'offline' : 'disabled';
      subscription.nextCheckAt = subscription.monitorEnabled
        ? new Date(Date.now() + Math.random() * 8_000).toISOString()
        : undefined;
      return subscription;
    });

    this.initialized = true;
    await this.persistNow();
    this.timer = setInterval(() => void this.tick(), this.checkIntervalMs);
    this.timer.unref();
    this.startupTimer = setTimeout(() => void this.tick(), 1_000);
    this.startupTimer.unref();
  }

  listPlatforms() {
    return this.registry.list().map((adapter) => ({
      id: adapter.id,
      displayName: adapter.displayName,
      capabilities: adapter.capabilities,
    }));
  }

  listSubscriptions(): LiveSubscription[] {
    return this.subscriptions;
  }

  listSessions(limit = 100): LiveSession[] {
    return [...this.sessions]
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, Math.min(500, Math.max(1, limit)));
  }

  getSession(id: string): LiveSession | undefined {
    return this.sessions.find((session) => session.id === id);
  }

  async createSubscription(input: CreateLiveSubscriptionInput): Promise<LiveSubscription> {
    const url = input.url?.trim();
    if (!url || url.length > 4096) throw new Error('请输入有效的直播间地址');
    const { url: sourceUrl, adapter, match } = this.registry.match(url);
    const canonicalUrl = match.canonicalUrl || sourceUrl;
    if (this.subscriptions.some((item) => item.canonicalUrl === canonicalUrl || item.inputUrl === sourceUrl)) {
      throw new Error('这个直播间已经在监控列表中');
    }
    if (input.quality && !adapter.capabilities.qualityLevels.includes(input.quality)) {
      throw new Error('该平台暂不支持所选清晰度');
    }

    const outputDirectory = this.settings.resolveOutputDirectory(input.outputDirectory);
    await fsp.mkdir(outputDirectory, { recursive: true });
    await this.settings.rememberOutputDirectory('live', outputDirectory);
    const timestamp = nowIso();
    const subscription: LiveSubscription = {
      id: randomUUID(),
      platformId: adapter.id,
      inputUrl: sourceUrl,
      canonicalUrl,
      roomId: match.roomId,
      monitorEnabled: true,
      notifyOnly: input.notifyOnly === true,
      quality: input.quality || adapter.capabilities.qualityLevels[0] || 'source',
      outputDirectory,
      segmentEnabled: input.segmentEnabled !== false,
      segmentDurationSec: normalizeSegmentDuration(input.segmentDurationSec),
      autoRemuxMp4: input.autoRemuxMp4 !== false,
      state: 'offline',
      consecutiveFailures: 0,
      suppressAutoRecordUntilOffline: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      schemaVersion: 1,
    };
    this.subscriptions.unshift(subscription);
    await this.persistNow();
    this.emitSubscription(subscription);
    void this.checkSubscription(subscription.id);
    return subscription;
  }

  async updateSubscription(id: string, patch: UpdateLiveSubscriptionInput): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    if (patch.outputDirectory !== undefined) {
      subscription.outputDirectory = this.settings.resolveOutputDirectory(patch.outputDirectory);
      await fsp.mkdir(subscription.outputDirectory, { recursive: true });
    }
    if (patch.quality !== undefined) {
      const adapter = this.registry.get(subscription.platformId);
      if (!adapter?.capabilities.qualityLevels.includes(patch.quality)) throw new Error('该平台不支持所选清晰度');
      subscription.quality = patch.quality;
    }
    if (patch.notifyOnly !== undefined && patch.notifyOnly !== subscription.notifyOnly) {
      subscription.notifyOnly = patch.notifyOnly;
      if (!patch.notifyOnly) subscription.suppressAutoRecordUntilOffline = false;
      if (subscription.monitorEnabled && !this.recordingBySubscription.has(subscription.id)) {
        subscription.nextCheckAt = nowIso();
      }
    }
    if (patch.segmentEnabled !== undefined) subscription.segmentEnabled = patch.segmentEnabled;
    if (patch.segmentDurationSec !== undefined) {
      subscription.segmentDurationSec = Math.min(7200, Math.max(60, patch.segmentDurationSec));
    }
    if (patch.autoRemuxMp4 !== undefined) subscription.autoRemuxMp4 = patch.autoRemuxMp4;
    this.touch(subscription);
    await this.persistNow();
    return subscription;
  }

  async deleteSubscription(id: string): Promise<void> {
    const subscription = this.findSubscription(id);
    if (subscription.currentSessionId) await this.requestStop(subscription, 'user-stop');
    this.subscriptions = this.subscriptions.filter((item) => item.id !== id);
    this.checkControllers.get(id)?.abort();
    this.checkControllers.delete(id);
    await this.persistNow();
  }

  async deleteSessions(ids: string[], deleteFiles: boolean): Promise<DeleteLiveSessionsResult> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) {
      throw new Error('请选择要删除的录制记录');
    }
    if (typeof deleteFiles !== 'boolean') throw new Error('请选择是否同时删除录制文件');

    const idSet = new Set(ids);
    const selected = this.sessions.filter((session) => idSet.has(session.id));
    if (selected.some((session) => ['starting', 'recording', 'stopping'].includes(session.status))) {
      throw new Error('所选记录包含正在录制的场次，请先停止录制再删除');
    }

    const filePaths = deleteFiles
      ? [...new Set(selected.flatMap((session) => session.files.map((file) => file.path)))]
      : [];
    if (filePaths.some((filePath) => !path.isAbsolute(filePath)
      || !isDirectoryAuthorized(path.dirname(filePath), this.settings.value.authorizedDirectories))) {
      throw new Error('部分录制文件不在已授权目录内，已取消文件删除；可选择仅删除记录');
    }

    let failedFileCount = 0;
    const deletedIds: string[] = [];
    const failedIds: string[] = [];
    for (const session of selected) {
      let sessionFailedFiles = 0;
      if (deleteFiles) {
        const sessionPaths = [...new Set(session.files.map((file) => file.path))];
        for (const filePath of sessionPaths) {
          try {
            await fsp.unlink(filePath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') sessionFailedFiles += 1;
          }
        }
      }
      if (sessionFailedFiles > 0) {
        failedFileCount += sessionFailedFiles;
        failedIds.push(session.id);
      } else {
        deletedIds.push(session.id);
      }
    }

    const deletedIdSet = new Set(deletedIds);
    this.sessions = this.sessions.filter((session) => !deletedIdSet.has(session.id));
    await this.persistNow();
    return { deletedCount: deletedIds.length, deletedIds, failedFileCount, failedIds };
  }

  async checkNow(id: string): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    if (this.recordingBySubscription.has(id)) throw new Error('该直播间正在录制，无需重复检测');
    await this.waitForCheck(id);
    await this.checkSubscription(id, true);
    if (subscription.state === 'error') {
      throw new Error(subscription.lastErrorMessage || '直播状态检测失败');
    }
    return subscription;
  }

  async startMonitor(id: string): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    subscription.monitorEnabled = true;
    subscription.suppressAutoRecordUntilOffline = false;
    subscription.state = 'offline';
    subscription.nextCheckAt = nowIso();
    this.touch(subscription);
    await this.persistNow();
    void this.checkSubscription(id);
    return subscription;
  }

  async stopMonitor(id: string): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    subscription.monitorEnabled = false;
    subscription.nextCheckAt = undefined;
    this.checkControllers.get(id)?.abort();
    if (subscription.currentSessionId) await this.requestStop(subscription, 'monitor-stopped');
    subscription.state = 'disabled';
    this.touch(subscription);
    await this.persistNow();
    return subscription;
  }

  async recordNow(id: string): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    if (this.recordingBySubscription.has(id)) return subscription;
    if (this.recordingBySubscription.size >= this.maxConcurrentRecordings) {
      throw new Error('同时录制数量已达上限，请等待其他场次结束或停止一场录制');
    }
    await this.waitForCheck(id);
    subscription.suppressAutoRecordUntilOffline = false;
    await this.checkSubscription(id, true, true);
    if (subscription.state === 'error') throw new Error(subscription.lastErrorMessage || '直播状态检测失败');
    if (!this.recordingBySubscription.has(id)) throw new Error('主播当前未开播或暂时没有可用直播流');
    return subscription;
  }

  async stopRecording(id: string): Promise<LiveSubscription> {
    const subscription = this.findSubscription(id);
    if (!subscription.currentSessionId) return subscription;
    subscription.suppressAutoRecordUntilOffline = true;
    await this.requestStop(subscription, 'user-stop');
    this.touch(subscription);
    return subscription;
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    for (const controller of this.checkControllers.values()) controller.abort();
    for (const [subscriptionId, sessionId] of this.recordingBySubscription) {
      this.stopReasons.set(sessionId, 'app-shutdown');
      const subscription = this.subscriptions.find((item) => item.id === subscriptionId);
      if (subscription) subscription.state = 'stopping';
    }
    await this.recorder.stopAll();
    await Promise.allSettled([...this.recordingRuns]);
    await this.persistNow();
  }

  private findSubscription(id: string): LiveSubscription {
    const subscription = this.subscriptions.find((item) => item.id === id);
    if (!subscription) throw new Error('直播监控不存在或已删除');
    return subscription;
  }

  private platformSemaphore(platformId: string): Semaphore {
    let semaphore = this.platformSemaphores.get(platformId);
    if (!semaphore) {
      semaphore = new Semaphore(3);
      this.platformSemaphores.set(platformId, semaphore);
    }
    return semaphore;
  }

  private async waitForCheck(id: string): Promise<void> {
    if (!this.checks.has(id)) return;
    await new Promise<void>((resolve) => {
      let waiters = this.checkWaiters.get(id);
      if (!waiters) {
        waiters = new Set();
        this.checkWaiters.set(id, waiters);
      }
      waiters.add(resolve);
    });
  }

  private finishCheck(id: string): void {
    this.checks.delete(id);
    this.checkControllers.delete(id);
    const waiters = this.checkWaiters.get(id);
    this.checkWaiters.delete(id);
    for (const resolve of waiters || []) resolve();
  }

  private async tick(): Promise<void> {
    if (this.shuttingDown) return;
    const now = Date.now();
    for (const subscription of this.subscriptions) {
      if (!subscription.monitorEnabled || this.checks.has(subscription.id)) continue;
      if (this.recordingBySubscription.has(subscription.id)) continue;
      if (['starting', 'stopping'].includes(subscription.state)) continue;
      if (subscription.nextCheckAt && Date.parse(subscription.nextCheckAt) > now) continue;
      void this.checkSubscription(subscription.id);
    }
  }

  private async checkSubscription(id: string, manual = false, forceRecord = false): Promise<void> {
    const subscription = this.subscriptions.find((item) => item.id === id);
    if (!subscription || this.checks.has(id) || this.recordingBySubscription.has(id)) return;
    if (!subscription.monitorEnabled && !manual) return;
    const adapter = this.registry.get(subscription.platformId);
    if (!adapter) {
      this.applyError(subscription, new LivePlatformError('UNSUPPORTED_URL', '直播平台适配器不存在', false));
      return;
    }

    this.checks.add(id);
    const controller = new AbortController();
    this.checkControllers.set(id, controller);
    subscription.state = 'checking';
    subscription.lastErrorMessage = undefined;
    this.touch(subscription);

    const platformSemaphore = this.platformSemaphore(subscription.platformId);
    try {
      await this.checkSemaphore.acquire();
      await platformSemaphore.acquire();
      let snapshot: LiveSnapshot;
      try {
        const cookieContent = await this.cookies.read().catch(() => undefined);
        snapshot = await adapter.resolve({
          inputUrl: subscription.inputUrl,
          canonicalUrl: subscription.canonicalUrl,
          roomId: subscription.roomId,
          quality: subscription.quality,
        }, {
          signal: controller.signal,
          proxyUrl: this.settings.value.proxyUrl || undefined,
          getCookieHeader: async (url) => cookieContent
            ? cookieHeaderForUrl(cookieContent, url)
            : undefined,
        });
      } finally {
        platformSemaphore.release();
        this.checkSemaphore.release();
      }

      if (this.shuttingDown || !this.subscriptions.includes(subscription)) return;
      if (!subscription.monitorEnabled && !manual) return;
      this.applySnapshot(subscription, adapter, snapshot, forceRecord);
    } catch (error) {
      if (this.shuttingDown || controller.signal.aborted) return;
      if (this.subscriptions.includes(subscription)) this.applyError(subscription, error);
    } finally {
      this.finishCheck(id);
    }
  }

  private applySnapshot(
    subscription: LiveSubscription,
    adapter: LivePlatformAdapter,
    snapshot: LiveSnapshot,
    forceRecord: boolean,
  ): void {
    const checkedAt = nowIso();
    subscription.lastCheckedAt = checkedAt;
    subscription.consecutiveFailures = 0;
    subscription.lastErrorCode = undefined;
    subscription.lastErrorMessage = undefined;
    if (snapshot.canonicalUrl) subscription.canonicalUrl = snapshot.canonicalUrl;
    subscription.roomId = snapshot.roomId || subscription.roomId;
    subscription.anchorName = snapshot.anchorName || subscription.anchorName;
    subscription.roomTitle = snapshot.roomTitle || subscription.roomTitle;

    if (!subscription.monitorEnabled && !forceRecord) {
      subscription.state = 'disabled';
      subscription.nextCheckAt = undefined;
      this.touch(subscription);
      return;
    }

    if (!snapshot.isLive) {
      subscription.suppressAutoRecordUntilOffline = false;
      subscription.state = subscription.monitorEnabled ? 'offline' : 'disabled';
      subscription.nextCheckAt = subscription.monitorEnabled
        ? this.nextPollAt(this.pollIntervalSec)
        : undefined;
      this.touch(subscription);
      return;
    }

    subscription.lastLiveAt = checkedAt;
    const interval = subscription.notifyOnly ? 600 : this.pollIntervalSec;
    if (subscription.notifyOnly && !forceRecord) {
      subscription.state = 'live';
      subscription.nextCheckAt = this.nextPollAt(interval);
      this.touch(subscription);
      return;
    }

    if (subscription.suppressAutoRecordUntilOffline && !forceRecord) {
      subscription.state = 'live';
      subscription.nextCheckAt = this.nextPollAt(interval);
      this.touch(subscription);
      return;
    }

    if (this.recordingBySubscription.has(subscription.id)) {
      subscription.state = 'recording';
      subscription.nextCheckAt = undefined;
      this.touch(subscription);
      return;
    }

    if (this.recordingBySubscription.size >= this.maxConcurrentRecordings) {
      if (forceRecord) {
        throw new LivePlatformError(
          'RECORDING_CAPACITY_FULL',
          '同时录制数量已达上限，请等待其他场次结束或停止一场录制',
        );
      }
      subscription.state = 'live';
      subscription.nextCheckAt = this.nextPollAt(45);
      this.touch(subscription);
      return;
    }

    const stream = snapshot.streams[0];
    if (!stream) {
      this.applyError(subscription, new LivePlatformError(
        'STREAM_UNAVAILABLE',
        '主播正在直播，但没有可用播放地址',
      ));
      return;
    }

    subscription.state = 'starting';
    subscription.nextCheckAt = undefined;
    this.touch(subscription);
    const session = this.createSession(subscription, snapshot);
    const anchor = sanitizeFileName(subscription.anchorName || '主播', '主播');
    const directory = path.join(subscription.outputDirectory, anchor);
    const fileStem = `${timestampForFile(new Date(session.startedAt))}_${anchor}_${session.id.slice(0, 8)}`;
    const headers = adapter.getRecordingHeaders?.(snapshot) || {
      referer: subscription.canonicalUrl || subscription.inputUrl,
    };
    const run = this.runRecording(subscription, session, stream.url, headers, directory, fileStem)
      .catch((error: unknown) => {
        const details = errorDetails(error);
        if (this.recordingBySubscription.get(subscription.id) === session.id) {
          this.recordingBySubscription.delete(subscription.id);
        }
        if (subscription.currentSessionId === session.id) subscription.currentSessionId = undefined;
        this.lastProgressPersistAt.delete(session.id);
        if (this.subscriptions.includes(subscription) && !this.shuttingDown) {
          this.applyError(subscription, error);
        }
        this.finishSession(session, 'failed', details.code, details.message);
      })
      .finally(() => this.recordingRuns.delete(run));
    this.recordingRuns.add(run);
  }

  private applyError(subscription: LiveSubscription, error: unknown): void {
    const details = errorDetails(error);
    subscription.consecutiveFailures += 1;
    subscription.lastErrorCode = details.code;
    subscription.lastErrorMessage = details.message;
    subscription.lastCheckedAt = nowIso();
    subscription.state = 'error';
    const base = details.retryable
      ? Math.min(900, 30 * 2 ** Math.min(5, subscription.consecutiveFailures - 1))
      : 900;
    subscription.nextCheckAt = this.nextPollAt(base);
    this.touch(subscription);
  }

  private nextPollAt(seconds: number): string {
    const jitter = seconds * 0.1 * (Math.random() * 2 - 1);
    return new Date(Date.now() + Math.max(5, seconds + jitter) * 1000).toISOString();
  }

  private createSession(subscription: LiveSubscription, snapshot: LiveSnapshot): LiveSession {
    const timestamp = nowIso();
    const session: LiveSession = {
      id: randomUUID(),
      subscriptionId: subscription.id,
      platformId: subscription.platformId,
      roomId: snapshot.roomId || subscription.roomId,
      anchorName: snapshot.anchorName || subscription.anchorName || '主播',
      roomTitle: snapshot.roomTitle || subscription.roomTitle,
      status: 'starting',
      startedAt: timestamp,
      durationMs: 0,
      downloadedBytes: 0,
      files: [],
      reconnectCount: 0,
    };
    this.sessions.unshift(session);
    this.sessions = this.sessions.slice(0, 500);
    subscription.currentSessionId = session.id;
    this.recordingBySubscription.set(subscription.id, session.id);
    this.emitSession(session);
    this.schedulePersist();
    return session;
  }

  private async runRecording(
    subscription: LiveSubscription,
    session: LiveSession,
    streamUrl: string,
    headers: Record<string, string>,
    directory: string,
    fileStem: string,
  ): Promise<void> {
    session.status = 'recording';
    subscription.state = 'recording';
    this.emitSession(session);
    this.emitSubscription(subscription);

    const result: LiveRecordResult = await this.recorder.record({
      sessionId: session.id,
      streamUrl,
      headers,
      proxyUrl: this.settings.value.proxyUrl || undefined,
      outputDirectory: directory,
      fileStem,
      segmentEnabled: subscription.segmentEnabled,
      segmentDurationSec: subscription.segmentDurationSec,
    }, (progress) => {
      session.durationMs = progress.durationMs;
      session.downloadedBytes = progress.downloadedBytes;
      session.speedBytesPerSecond = progress.speedBytesPerSecond;
      this.emitSession(session);
      const now = Date.now();
      if (now - (this.lastProgressPersistAt.get(session.id) || 0) >= 15_000) {
        this.lastProgressPersistAt.set(session.id, now);
        this.schedulePersist();
      }
    });

    const files: LiveOutputFile[] = await Promise.all(result.filePaths.map(async (filePath) => {
      const stat = await fsp.stat(filePath).catch(() => undefined);
      return { path: filePath, format: 'ts' as const, bytes: stat?.size, complete: true };
    }));
    session.downloadedBytes = Math.max(
      session.downloadedBytes,
      files.reduce((total, file) => total + (file.bytes || 0), 0),
    );

    const outputFiles: LiveOutputFile[] = [];
    if (subscription.autoRemuxMp4 && !this.shuttingDown) {
      for (const file of files) {
        if (file.format !== 'ts') {
          outputFiles.push(file);
          continue;
        }
        const mp4Path = file.path.replace(/\.ts$/i, '.mp4');
        try {
          await runFfmpeg(['-y', '-i', file.path, '-c', 'copy', '-movflags', '+faststart', mp4Path]);
          const stat = await fsp.stat(mp4Path).catch(() => undefined);
          if (!stat?.size) throw new Error('MP4 file is empty');

          let sourceRemoved = false;
          try {
            await fsp.unlink(file.path);
            sourceRemoved = true;
          } catch (error) {
            sourceRemoved = (error as NodeJS.ErrnoException).code === 'ENOENT';
          }
          if (!sourceRemoved) outputFiles.push(file);
          outputFiles.push({ path: mp4Path, format: 'mp4', bytes: stat.size, complete: true });
        } catch {
          // Keep the original TS when remuxing or source cleanup cannot complete safely.
          outputFiles.push(file);
        }
      }
    } else {
      outputFiles.push(...files);
    }
    session.files = outputFiles;

    const requestedReason = this.stopReasons.get(session.id);
    this.stopReasons.delete(session.id);
    let endReason: LiveSessionEndReason;
    let errorCode: LiveSession['errorCode'];
    let errorMessage: string | undefined;

    if (requestedReason) {
      endReason = requestedReason;
    } else if (result.stalled) {
      endReason = 'stall-timeout';
      errorCode = 'STALL_TIMEOUT';
      errorMessage = '长时间没有收到直播媒体数据';
      session.status = 'failed';
    } else if (result.exitCode === 0 || result.exitCode === 255) {
      endReason = 'stream-ended';
    } else {
      endReason = 'ffmpeg-error';
      errorCode = 'FFMPEG_ERROR';
      errorMessage = redactSensitiveText(result.stderr.split(/\r?\n/).filter(Boolean).pop() || 'FFmpeg 录制异常退出');
      session.status = 'failed';
    }

    session.status = requestedReason === 'app-shutdown'
      ? 'interrupted'
      : endReason === 'stream-ended' || requestedReason
        ? 'completed'
        : 'failed';
    session.endReason = endReason;
    session.endedAt = nowIso();
    session.durationMs = Math.max(session.durationMs, Date.parse(session.endedAt) - Date.parse(session.startedAt));
    session.errorCode = errorCode;
    session.errorMessage = errorMessage;
    subscription.currentSessionId = undefined;
    this.recordingBySubscription.delete(subscription.id);
    this.lastProgressPersistAt.delete(session.id);

    if (this.subscriptions.includes(subscription)) {
      if (session.status === 'failed' && subscription.monitorEnabled && !this.shuttingDown) {
        this.applyError(subscription, new LivePlatformError(
          errorCode || 'FFMPEG_ERROR',
          errorMessage || '直播录制异常结束',
        ));
      } else if (subscription.monitorEnabled && !this.shuttingDown) {
        subscription.state = 'live';
        subscription.nextCheckAt = this.nextPollAt(15);
      } else {
        subscription.state = 'disabled';
        subscription.nextCheckAt = undefined;
      }
      this.touch(subscription);
    }
    this.emitSession(session);
    this.schedulePersist();
  }

  private async requestStop(subscription: LiveSubscription, reason: LiveSessionEndReason): Promise<void> {
    const sessionId = subscription.currentSessionId;
    if (!sessionId) return;
    this.stopReasons.set(sessionId, reason);
    const session = this.getSession(sessionId);
    if (session) {
      session.status = 'stopping';
      this.emitSession(session);
    }
    subscription.state = 'stopping';
    this.emitSubscription(subscription);
    await this.recorder.stop(sessionId);
  }

  private finishSession(
    session: LiveSession,
    status: 'failed' | 'interrupted',
    code?: LiveSession['errorCode'],
    message?: string,
  ): void {
    if (['completed', 'failed', 'interrupted'].includes(session.status)) return;
    session.status = status;
    session.errorCode = code;
    session.errorMessage = message;
    session.endedAt = nowIso();
    session.endReason = code === 'DISK_FULL' ? 'disk-full' : 'unknown';
    this.emitSession(session);
    this.schedulePersist();
  }

  private touch(subscription: LiveSubscription): void {
    subscription.updatedAt = nowIso();
    this.emitSubscription(subscription);
    this.schedulePersist();
  }

  private emitSubscription(subscription: LiveSubscription): void {
    this.onEvent({ type: 'live-subscription-updated', subscription: { ...subscription } });
  }

  private emitSession(session: LiveSession): void {
    this.onEvent({ type: 'live-session-updated', session: { ...session, files: [...session.files] } });
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persistNow().catch(() => undefined);
    }, 1_000);
    this.persistTimer.unref();
  }

  private async persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    const subscriptions = [...this.subscriptions];
    const sessions = [...this.sessions];
    this.persistChain = this.persistChain.catch(() => undefined).then(async () => {
      await Promise.all([
        this.store.saveSubscriptions(subscriptions),
        this.store.saveSessions(sessions),
      ]);
    });
    await this.persistChain;
  }
}
