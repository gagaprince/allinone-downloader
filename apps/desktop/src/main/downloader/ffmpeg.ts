import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findFfmpeg } from './binaries';

export class FfmpegUnavailableError extends Error {
  constructor() {
    super('未找到 FFmpeg，请重新安装应用或在设置中指定 FFmpeg 路径');
    this.name = 'FfmpegUnavailableError';
  }
}

export async function runFfmpeg(
  args: string[],
  signal?: AbortSignal,
): Promise<void> {
  const ffmpegPath = findFfmpeg();
  if (!ffmpegPath) throw new FfmpegUnavailableError();

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      callback();
    };

    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-6000);
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code, closeSignal) => {
      if (signal?.aborted) {
        finish(() => reject(new DOMException('Aborted', 'AbortError')));
        return;
      }
      if (code === 0) {
        finish(resolve);
      } else {
        if (process.env.CI === 'true' || process.env.VITEST === 'true') {
          console.error(`[ffmpeg] exited with code=${code} signal=${closeSignal ?? '-'}: ${stderr.trim().slice(-2000)}`);
        }
        const message = /No space left/i.test(stderr)
          ? '磁盘空间不足，合并失败'
          : /Invalid data|could not find codec|dimensions not set|Cannot determine format|Operation not permitted/i.test(stderr)
            ? '无法识别下载后的媒体内容，可能是网站加密、分片不完整或格式不受支持；请重新嗅探或切换来源'
            : '音视频合并失败，请重试或切换清晰度';
        finish(() => reject(new Error(message)));
      }
    });

    const abort = (): void => {
      if (process.platform === 'win32') child.kill();
      else child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export interface MergeResult {
  path: string;
  extension: 'mp4' | 'mkv';
}

export async function extractAudioToM4a(
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await runFfmpeg([
      '-y', '-i', inputPath, '-map', '0:a:0', '-c:a', 'copy', outputPath,
    ], signal);
    return;
  } catch (error) {
    if (signal?.aborted) throw error;
    await fsp.rm(outputPath, { force: true }).catch(() => undefined);
  }

  await runFfmpeg([
    '-y', '-i', inputPath, '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', outputPath,
  ], signal);
}

export async function mergeHlsMedia(options: {
  videoPath: string;
  audioPath?: string;
  subtitlePath?: string;
  outputDirectory: string;
  outputStem: string;
  signal?: AbortSignal;
}): Promise<MergeResult> {
  await fsp.mkdir(options.outputDirectory, { recursive: true });
  const mp4Path = path.join(options.outputDirectory, `${options.outputStem}.mp4`);
  const inputs = ['-i', options.videoPath];
  if (options.audioPath) inputs.push('-i', options.audioPath);
  const subtitleInputIndex = options.subtitlePath ? (options.audioPath ? 2 : 1) : undefined;
  if (options.subtitlePath) inputs.push('-i', options.subtitlePath);

  const maps = options.audioPath
    ? ['-map', '0:v:0', '-map', '1:a:0']
    : ['-map', '0:v:0', '-map', '0:a?'];
  if (options.subtitlePath && subtitleInputIndex !== undefined) {
    maps.push('-map', `${subtitleInputIndex}:s:0`);
  }
  const mediaCodecs = ['-c:v', 'copy', '-c:a', 'copy'];

  try {
    await runFfmpeg(
      [
        '-y',
        ...inputs,
        ...maps,
        ...mediaCodecs,
        ...(options.subtitlePath ? ['-c:s', 'mov_text'] : []),
        '-movflags',
        '+faststart',
        mp4Path,
      ],
      options.signal,
    );
    return { path: mp4Path, extension: 'mp4' };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    await fsp.rm(mp4Path, { force: true }).catch(() => undefined);
  }

  const mkvPath = path.join(options.outputDirectory, `${options.outputStem}.mkv`);
  try {
    await runFfmpeg([
      '-y',
      ...inputs,
      ...maps,
      ...mediaCodecs,
      ...(options.subtitlePath ? ['-c:s', 'copy'] : []),
      mkvPath,
    ], options.signal);
  } catch (error) {
    if (
      options.subtitlePath &&
      !options.signal?.aborted &&
      !(error instanceof Error && error.message.includes('磁盘空间不足'))
    ) {
      await fsp.rm(mkvPath, { force: true }).catch(() => undefined);
      return mergeHlsMedia({ ...options, subtitlePath: undefined });
    }
    throw error;
  }
  return { path: mkvPath, extension: 'mkv' };
}
