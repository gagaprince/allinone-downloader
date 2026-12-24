import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveSnapshot, LiveSubscription } from '@downloader/shared';
import { SettingsStore } from '../settings';
import { runFfmpeg } from '../downloader/ffmpeg';
import { LiveManager } from './live-manager';
import { LiveStore } from './live-store';
import { LivePlatformRegistry } from './platforms/registry';
import type { LivePlatformAdapter } from './platforms/types';
import type {
  LiveRecordOptions,
  LiveRecordResult,
  LiveRecorder,
} from './ffmpeg-live-recorder';

vi.mock('../downloader/ffmpeg', () => ({ runFfmpeg: vi.fn() }));

const managers: LiveManager[] = [];
const directories: string[] = [];

class ControlledRecorder implements LiveRecorder {
  readonly pending = new Map<string, {
    options: LiveRecordOptions;
    resolve(result: LiveRecordResult): void;
  }>();

  readonly stopCalls: string[] = [];
  readonly recordCalls: string[] = [];

  record(options: LiveRecordOptions): Promise<LiveRecordResult> {
    this.recordCalls.push(options.sessionId);
    return new Promise((resolve) => {
      this.pending.set(options.sessionId, { options, resolve });
    });
  }

  async stop(sessionId: string): Promise<void> {
    this.stopCalls.push(sessionId);
    this.complete(sessionId, 0);
  }

  async stopAll(): Promise<void> {
    for (const sessionId of [...this.pending.keys()]) await this.stop(sessionId);
  }

  complete(sessionId: string, exitCode: number, stderr = '', filePaths: string[] = []): void {
    const recording = this.pending.get(sessionId);
    if (!recording) return;
    this.pending.delete(sessionId);
    recording.resolve({
      exitCode,
      stopRequested: false,
      stalled: false,
      stderr,
      filePaths,
    });
  }
}

function liveSnapshot(isLive: boolean): LiveSnapshot {
  return {
    isLive,
    roomId: 'room-1',
    anchorName: '测试主播',
    roomTitle: '测试直播间',
    streams: isLive ? [{
      protocol: 'flv',
      url: 'https://pull.example.com/live.flv?sign=secret',
      quality: 'source',
    }] : [],
    resolvedAt: new Date().toISOString(),
  };
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${description}`);
}

async function createHarness(
  initialSnapshot: LiveSnapshot,
  options: { storedSegmentDurationSec?: number } = {},
): Promise<{
  manager: LiveManager;
  recorder: ControlledRecorder;
  setSnapshot(snapshot: LiveSnapshot): void;
}> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-live-'));
  directories.push(root);
  const outputDirectory = path.join(root, 'Downloads');
  const settings = new SettingsStore(path.join(root, 'settings.json'), outputDirectory);
  await settings.initialize();

  let snapshot = initialSnapshot;
  const adapter: LivePlatformAdapter = {
    id: 'mock-live',
    displayName: 'Mock Live',
    capabilities: {
      stableRoomMonitoring: true,
      shortLinkSupported: false,
      cookieMode: 'none',
      qualityLevels: ['source'],
      experimental: true,
    },
    match: (inputUrl) => inputUrl.hostname === 'live.example.com' ? { roomId: 'room-1' } : undefined,
    resolve: async () => snapshot,
  };
  const registry = new LivePlatformRegistry();
  registry.register(adapter);
  const recorder = new ControlledRecorder();
  const subscriptionsPath = path.join(root, 'live-subscriptions.json');
  const sessionsPath = path.join(root, 'live-sessions.json');
  if (options.storedSegmentDurationSec !== undefined) {
    const now = new Date().toISOString();
    await fsp.writeFile(subscriptionsPath, JSON.stringify([{
      id: 'legacy-segment-duration',
      platformId: 'mock-live',
      inputUrl: 'https://live.example.com/room-1',
      monitorEnabled: false,
      notifyOnly: true,
      quality: 'source',
      outputDirectory,
      segmentEnabled: true,
      segmentDurationSec: options.storedSegmentDurationSec,
      autoRemuxMp4: false,
      state: 'disabled',
      consecutiveFailures: 0,
      suppressAutoRecordUntilOffline: false,
      createdAt: now,
      updatedAt: now,
      schemaVersion: 1,
    } satisfies LiveSubscription]));
  }
  const manager = new LiveManager(
    new LiveStore(subscriptionsPath, sessionsPath),
    registry,
    settings,
    { read: async () => undefined },
    recorder,
    () => undefined,
    {
      checkIntervalMs: 60_000,
      defaultPollIntervalSec: 3_600,
      maxConcurrentRecordings: 2,
    },
  );
  await manager.initialize();
  managers.push(manager);

  return {
    manager,
    recorder,
    setSnapshot(nextSnapshot) {
      snapshot = nextSnapshot;
    },
  };
}

async function createSubscription(
  manager: LiveManager,
  notifyOnly = false,
  rawUrl = 'https://live.example.com/room-1',
): Promise<LiveSubscription> {
  return manager.createSubscription({
    url: rawUrl,
    notifyOnly,
    autoRemuxMp4: false,
    segmentEnabled: false,
  });
}

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.shutdown()));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
  vi.mocked(runFfmpeg).mockReset();
});

describe('LiveManager scheduling', () => {
  it('migrates the legacy 30-minute default segment duration to one hour', async () => {
    const harness = await createHarness(liveSnapshot(false), { storedSegmentDurationSec: 1800 });

    expect(harness.manager.listSubscriptions()).toHaveLength(1);
    expect(harness.manager.listSubscriptions()[0]?.segmentDurationSec).toBe(3600);
  });

  it('persists a canonical room URL discovered after resolving a short link', async () => {
    const snapshot = {
      ...liveSnapshot(false),
      canonicalUrl: 'https://live.example.com/stable-anchor',
    };
    const harness = await createHarness(snapshot);
    const subscription = await createSubscription(
      harness.manager,
      true,
      'https://live.example.com/short',
    );

    await waitFor(() => subscription.state === 'offline', '完成首次检测');
    expect(subscription.canonicalUrl).toBe('https://live.example.com/stable-anchor');
  });

  it('updates monitor-only and remux preferences for existing subscriptions', async () => {
    const harness = await createHarness(liveSnapshot(false));
    const subscription = await createSubscription(harness.manager, true);

    const updated = await harness.manager.updateSubscription(subscription.id, {
      notifyOnly: false,
      autoRemuxMp4: true,
    });
    expect(updated.notifyOnly).toBe(false);
    expect(updated.autoRemuxMp4).toBe(true);
    expect(updated.nextCheckAt).toBeDefined();
  });

  it('removes TS only after a successful MP4 remux and names files with the start time', async () => {
    const harness = await createHarness(liveSnapshot(true));
    const subscription = await createSubscription(harness.manager, true);
    await harness.manager.updateSubscription(subscription.id, { autoRemuxMp4: true });
    await harness.manager.recordNow(subscription.id);
    await waitFor(() => harness.recorder.pending.size === 1, '开始手动录制');

    const [sessionId, recording] = [...harness.recorder.pending.entries()][0]!;
    expect(recording.options.fileStem).toMatch(/^\d{8}_\d{6}_测试主播_[a-f0-9-]{8}$/);
    await fsp.mkdir(recording.options.outputDirectory, { recursive: true });
    const tsPath = path.join(recording.options.outputDirectory, `${recording.options.fileStem}.ts`);
    await fsp.writeFile(tsPath, 'test-ts-content');
    vi.mocked(runFfmpeg).mockImplementation(async (args) => {
      await fsp.writeFile(args[args.length - 1]!, 'test-mp4-content');
    });

    harness.recorder.complete(sessionId, 0, '', [tsPath]);
    await waitFor(() => subscription.currentSessionId === undefined, '完成转封装和清理');

    const session = harness.manager.getSession(sessionId)!;
    expect(session.files).toHaveLength(1);
    expect(session.files[0]?.format).toBe('mp4');
    await expect(fsp.access(tsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(runFfmpeg).toHaveBeenCalledOnce();
  });

  it('deletes session records separately from their files and rejects active sessions', async () => {
    const harness = await createHarness(liveSnapshot(true));
    const subscription = await createSubscription(harness.manager, true);
    const sessionIds: string[] = [];

    for (let index = 0; index < 2; index += 1) {
      await harness.manager.recordNow(subscription.id);
      await waitFor(() => harness.recorder.pending.size === 1, `开始第 ${index + 1} 场录制`);
      const [sessionId] = [...harness.recorder.pending.keys()];
      sessionIds.push(sessionId!);
      harness.recorder.complete(sessionId!, 0);
      await waitFor(() => subscription.currentSessionId === undefined, `结束第 ${index + 1} 场录制`);
    }

    for (const sessionId of sessionIds) {
      const session = harness.manager.getSession(sessionId)!;
      const filePath = path.join(subscription.outputDirectory, `${sessionId}.mp4`);
      await fsp.writeFile(filePath, 'video');
      session.files = [{ path: filePath, format: 'mp4', complete: true }];
    }
    const firstPath = harness.manager.getSession(sessionIds[0]!)!.files[0]!.path;
    const secondPath = harness.manager.getSession(sessionIds[1]!)!.files[0]!.path;

    const recordOnly = await harness.manager.deleteSessions([sessionIds[0]!], false);
    expect(recordOnly.deletedIds).toEqual([sessionIds[0]]);
    await expect(fsp.access(firstPath)).resolves.toBeUndefined();
    expect(harness.manager.getSession(sessionIds[0]!)).toBeUndefined();

    const withFiles = await harness.manager.deleteSessions([sessionIds[1]!], true);
    expect(withFiles.failedFileCount).toBe(0);
    await expect(fsp.access(secondPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await harness.manager.recordNow(subscription.id);
    await waitFor(() => harness.recorder.pending.size === 1, '开始第三场录制');
    const activeId = subscription.currentSessionId!;
    await expect(harness.manager.deleteSessions([activeId], false)).rejects.toThrow(/正在录制/);
    await harness.manager.stopRecording(subscription.id);
  });

  it('does not duplicate a recording and suppresses automatic restart after manual stop', async () => {
    const harness = await createHarness(liveSnapshot(true));
    const subscription = await createSubscription(
      harness.manager,
      false,
      '快来看看 https://live.example.com/room-1 正在直播',
    );
    expect(subscription.inputUrl).toBe('https://live.example.com/room-1');

    await waitFor(() => harness.recorder.pending.size === 1, '自动开始录制');
    const sessionId = subscription.currentSessionId!;
    await expect(harness.manager.checkNow(subscription.id)).rejects.toThrow(/正在录制/);

    await harness.manager.stopRecording(subscription.id);
    await waitFor(() => subscription.currentSessionId === undefined, '停止并结束场次');
    expect(harness.manager.getSession(sessionId)?.status).toBe('completed');
    expect(harness.manager.getSession(sessionId)?.endReason).toBe('user-stop');

    await harness.manager.checkNow(subscription.id);
    expect(harness.recorder.pending.size).toBe(0);
    expect(subscription.state).toBe('live');

    harness.setSnapshot(liveSnapshot(false));
    await harness.manager.checkNow(subscription.id);
    expect(subscription.suppressAutoRecordUntilOffline).toBe(false);

    harness.setSnapshot(liveSnapshot(true));
    await harness.manager.checkNow(subscription.id);
    await waitFor(() => harness.recorder.pending.size === 1, '下一场直播自动录制');
  });

  it('allows explicit recording for notify-only and stopped monitors', async () => {
    const harness = await createHarness(liveSnapshot(true));
    const subscription = await createSubscription(harness.manager, true);
    await waitFor(() => subscription.state === 'live', '检测到直播但不自动录制');
    expect(harness.recorder.pending.size).toBe(0);

    await harness.manager.recordNow(subscription.id);
    await waitFor(() => harness.recorder.pending.size === 1, 'notify-only 下手动录制');
    await harness.manager.stopRecording(subscription.id);
    await waitFor(() => subscription.currentSessionId === undefined, '手动录制收尾');

    await harness.manager.stopMonitor(subscription.id);
    expect(subscription.monitorEnabled).toBe(false);
    await harness.manager.recordNow(subscription.id);
    await waitFor(() => harness.recorder.recordCalls.length === 2, '停止监控后手动录制');
  });

  it('uses error backoff after FFmpeg fails and clears it after a successful check', async () => {
    const harness = await createHarness(liveSnapshot(true));
    const subscription = await createSubscription(harness.manager);
    await waitFor(() => harness.recorder.pending.size === 1, '开始录制');
    const sessionId = subscription.currentSessionId!;

    harness.recorder.complete(sessionId, 1, 'ffmpeg exited with error');
    await waitFor(() => subscription.state === 'error', '录制失败状态');
    expect(subscription.lastErrorCode).toBe('FFMPEG_ERROR');
    expect(harness.manager.getSession(sessionId)?.status).toBe('failed');
    expect(Date.parse(subscription.nextCheckAt || '')).toBeGreaterThan(Date.now() + 20_000);

    harness.setSnapshot(liveSnapshot(false));
    await harness.manager.checkNow(subscription.id);
    expect(subscription.state).toBe('offline');
    expect(subscription.lastErrorCode).toBeUndefined();
  });
});
