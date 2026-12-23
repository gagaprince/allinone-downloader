import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findFfmpeg } from '../downloader/binaries';

export interface LiveRecordOptions {
  sessionId: string;
  streamUrl: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  outputDirectory: string;
  fileStem: string;
  segmentEnabled: boolean;
  segmentDurationSec: number;
  stallTimeoutMs?: number;
}

export interface LiveRecordProgress {
  durationMs: number;
  downloadedBytes: number;
  speedBytesPerSecond?: number;
}

export interface LiveRecordResult {
  exitCode: number | null;
  stopRequested: boolean;
  stalled: boolean;
  stderr: string;
  filePaths: string[];
}

export interface LiveRecorder {
  record(
    options: LiveRecordOptions,
    onProgress: (progress: LiveRecordProgress) => void,
  ): Promise<LiveRecordResult>;

  stop(sessionId: string): Promise<void>;

  stopAll(): Promise<void>;
}

interface ActiveProcess {
  child: ChildProcessWithoutNullStreams;
  exitPromise: Promise<number | null>;
  stopRequested: boolean;
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('close', (code) => resolve(code));
  });
}

async function listSegmentFiles(outputDirectory: string, fileStem: string): Promise<string[]> {
  return fsp.readdir(outputDirectory).then((entries) => entries
    .filter((name) => name.startsWith(fileStem) && name.endsWith('.ts'))
    .map((name) => path.join(outputDirectory, name))
    .sort()).catch(() => []);
}

async function totalSegmentBytes(filePaths: string[]): Promise<number> {
  const sizes = await Promise.all(filePaths.map(async (filePath) => {
    return (await fsp.stat(filePath).catch(() => undefined))?.size || 0;
  }));
  return sizes.reduce((total, size) => total + size, 0);
}

export class FfmpegLiveRecorder implements LiveRecorder {
  private readonly active = new Map<string, ActiveProcess>();

  async record(
    options: LiveRecordOptions,
    onProgress: (progress: LiveRecordProgress) => void,
  ): Promise<LiveRecordResult> {
    const ffmpegPath = findFfmpeg();
    if (!ffmpegPath) throw new Error('未找到 FFmpeg，请重新安装应用或在设置中指定 FFmpeg 路径');
    await fsp.mkdir(options.outputDirectory, { recursive: true });

    const outputPattern = path.join(
      options.outputDirectory,
      options.segmentEnabled ? `${options.fileStem}_%03d.ts` : `${options.fileStem}.ts`,
    );
    const headers = Object.entries(options.headers || {})
      .map(([name, value]) => `${name}: ${value}`)
      .join('\r\n');
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-progress', 'pipe:1',
      '-nostats',
      '-y',
      ...(headers ? ['-headers', `${headers}\r\n`] : []),
      ...(options.proxyUrl ? ['-http_proxy', options.proxyUrl] : []),
      '-i', options.streamUrl,
      '-map', '0:v:0?',
      '-map', '0:a:0?',
      '-c', 'copy',
      ...(options.segmentEnabled
        ? [
            '-f', 'segment',
            '-segment_time', String(Math.max(60, options.segmentDurationSec)),
            '-segment_format', 'mpegts',
            '-reset_timestamps', '1',
          ]
        : ['-f', 'mpegts']),
      outputPattern,
    ];

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(ffmpegPath, args, {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw error instanceof Error ? error : new Error('FFmpeg 启动失败');
    }

    const exitPromise = waitForExit(child);
    const active: ActiveProcess = { child, exitPromise, stopRequested: false };
    this.active.set(options.sessionId, active);

    let stderr = '';
    let stdoutBuffer = '';
    let totalBytes = 0;
    let measuredBytes = 0;
    let durationMs = 0;
    let speedBytesPerSecond: number | undefined;
    let lastProgressAt = Date.now();
    let lastProgressEmit = 0;
    let stalled = false;
    const startedAt = Date.now();
    const stallTimeoutMs = options.stallTimeoutMs ?? 120_000;

    const emitProgress = (): void => {
      onProgress({
        durationMs: Math.max(0, durationMs),
        downloadedBytes: Math.max(totalBytes, measuredBytes),
        speedBytesPerSecond,
      });
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-12_000);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      let changed = false;
      for (const line of lines) {
        const separator = line.indexOf('=');
        if (separator < 0) continue;
        const key = line.slice(0, separator).trim();
        const rawValue = line.slice(separator + 1).trim();
        const value = Number(rawValue);
        if (key === 'out_time_us' && Number.isFinite(value)) {
          durationMs = Math.max(0, Math.round(value / 1000));
          changed = true;
        } else if (key === 'total_size' && Number.isFinite(value)) {
          totalBytes = Math.max(0, value);
          changed = true;
        } else if (key === 'speed' && rawValue.endsWith('x')) {
          const speed = Number.parseFloat(rawValue);
          const currentBytes = Math.max(totalBytes, measuredBytes);
          if (Number.isFinite(speed) && currentBytes > 0 && durationMs > 0) {
            speedBytesPerSecond = Math.round(currentBytes / Math.max(1, durationMs / 1000) * speed);
          }
        }
      }
      if (changed) {
        lastProgressAt = Date.now();
        if (Date.now() - lastProgressEmit > 2_000) {
          lastProgressEmit = Date.now();
          emitProgress();
        }
      }
    });

    let measuring = false;
    const progressTimer = setInterval(() => {
      if (measuring || active.stopRequested || child.exitCode !== null) return;
      measuring = true;
      void listSegmentFiles(options.outputDirectory, options.fileStem)
        .then(async (filePaths) => {
          const nextBytes = await totalSegmentBytes(filePaths);
          if (nextBytes > measuredBytes) lastProgressAt = Date.now();
          measuredBytes = nextBytes;
          if (Date.now() - lastProgressEmit > 2_000) {
            lastProgressEmit = Date.now();
            emitProgress();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          measuring = false;
        });
    }, 2_000);
    progressTimer.unref();

    const stallTimer = setInterval(() => {
      if (active.stopRequested || child.exitCode !== null) return;
      if (Date.now() - startedAt < 30_000) return;
      if (Date.now() - lastProgressAt < stallTimeoutMs) return;
      stalled = true;
      active.stopRequested = true;
      child.kill('SIGTERM');
    }, 15_000);
    stallTimer.unref();

    const exitCode = await exitPromise;
    clearInterval(stallTimer);
    clearInterval(progressTimer);
    this.active.delete(options.sessionId);
    const files = await listSegmentFiles(options.outputDirectory, options.fileStem);
    measuredBytes = await totalSegmentBytes(files);
    emitProgress();

    return {
      exitCode,
      stopRequested: active.stopRequested,
      stalled,
      stderr,
      filePaths: files,
    };
  }

  async stop(sessionId: string): Promise<void> {
    const active = this.active.get(sessionId);
    if (!active || active.child.exitCode !== null) return;
    active.stopRequested = true;
    try {
      if (active.child.stdin.writable) active.child.stdin.write('q');
    } catch {
      // Fall through to forced termination.
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 15_000);
      timer.unref();
    });
    const result = await Promise.race([
      active.exitPromise.then(() => 'exited' as const),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    if (result === 'timeout' && active.child.exitCode === null) {
      active.child.kill('SIGTERM');
      const forceTimer = setTimeout(() => active.child.kill('SIGKILL'), 5_000);
      forceTimer.unref();
      await active.exitPromise;
      clearTimeout(forceTimer);
    }
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.active.keys()].map((sessionId) => this.stop(sessionId)));
  }

  has(sessionId: string): boolean {
    return this.active.has(sessionId);
  }
}
