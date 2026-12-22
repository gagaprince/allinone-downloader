import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { YtDlpUpdateStatus } from '@downloader/shared';
import { ensurePrivateDirectory } from '../storage';
import { findYtDlp } from './binaries';

const DEFAULT_RELEASE_URL = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

interface ReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string;
}

interface ReleaseInfo {
  tag_name?: string;
  assets?: ReleaseAsset[];
}

function assetName(): string {
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'win32') return 'yt-dlp.exe';
  return 'yt-dlp';
}

export function isYtDlpVersionOlder(current: string | undefined, latest: string): boolean {
  if (!current) return true;
  const currentParts = current.match(/\d+/g)?.map(Number);
  const latestParts = latest.match(/\d+/g)?.map(Number);
  if (!currentParts || !latestParts) return current !== latest;
  const length = Math.max(currentParts.length, latestParts.length);
  for (let index = 0; index < length; index += 1) {
    const left = currentParts[index] || 0;
    const right = latestParts[index] || 0;
    if (left < right) return true;
    if (left > right) return false;
  }
  return false;
}

async function runVersion(executablePath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(executablePath, ['--version'], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    const timer = setTimeout(() => child.kill(), 10_000);
    child.stdout.on('data', (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-500);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const version = output.trim().split(/\r?\n/)[0];
      resolve(code === 0 && version ? version : undefined);
    });
  });
}

export class YtDlpUpdater {
  private updating = false;

  constructor(options: {
    targetPath: string;
    releaseUrl?: string;
    currentExecutable?: () => string | undefined;
    fetchImpl?: typeof fetch;
  }) {
    this.targetPath = options.targetPath;
    this.releaseUrl = options.releaseUrl || DEFAULT_RELEASE_URL;
    this.currentExecutable = options.currentExecutable || findYtDlp;
    this.fetchImpl = options.fetchImpl || fetch;
  }

  private readonly targetPath: string;
  private readonly releaseUrl: string;
  private readonly currentExecutable: () => string | undefined;
  private readonly fetchImpl: typeof fetch;

  private async currentVersion(): Promise<string | undefined> {
    const executable = this.currentExecutable();
    return executable ? runVersion(executable) : undefined;
  }

  private async fetchRelease(): Promise<{ latestVersion: string; asset: ReleaseAsset }> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.releaseUrl, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'UniversalDownloader' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error('检查 yt-dlp 更新失败，请检查网络后重试');
    }
    if (!response.ok) throw new Error(`更新服务器暂时不可用（HTTP ${response.status}）`);
    const release = await response.json() as ReleaseInfo;
    const latestVersion = release.tag_name?.replace(/^v/, '');
    const asset = release.assets?.find((item) => item.name === assetName());
    if (!latestVersion || !asset?.browser_download_url) {
      throw new Error('更新信息不完整，请稍后再试');
    }
    return { latestVersion, asset };
  }

  async check(): Promise<YtDlpUpdateStatus> {
    const [{ latestVersion }, currentVersion] = await Promise.all([
      this.fetchRelease(),
      this.currentVersion(),
    ]);
    return {
      currentVersion,
      latestVersion,
      updateAvailable: isYtDlpVersionOlder(currentVersion, latestVersion),
    };
  }

  async update(): Promise<YtDlpUpdateStatus> {
    if (this.updating) throw new Error('正在下载更新，请稍候');
    this.updating = true;
    const temporaryPath = `${this.targetPath}.${process.pid}.${randomUUID()}.download`;
    const backupPath = `${this.targetPath}.${process.pid}.backup`;
    let hasBackup = false;

    try {
      const { latestVersion, asset } = await this.fetchRelease();
      const response = await this.fetchImpl(asset.browser_download_url!, {
        headers: { 'User-Agent': 'UniversalDownloader' },
        signal: AbortSignal.timeout(10 * 60_000),
      });
      if (!response.ok) throw new Error(`下载 yt-dlp 更新失败（HTTP ${response.status}）`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) throw new Error('下载的 yt-dlp 更新为空');
      if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error('yt-dlp 更新包超过允许的大小');
      if (asset.digest?.startsWith('sha256:')) {
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== asset.digest.slice('sha256:'.length).toLowerCase()) {
          throw new Error('yt-dlp 更新包校验失败，未安装该版本');
        }
      }

      await ensurePrivateDirectory(path.dirname(this.targetPath));
      await fsp.writeFile(temporaryPath, bytes, { mode: 0o700 });
      if (process.platform !== 'win32') await fsp.chmod(temporaryPath, 0o755);
      const downloadedVersion = await runVersion(temporaryPath);
      if (!downloadedVersion) throw new Error('下载的 yt-dlp 无法启动，未替换当前版本');

      try {
        await fsp.rename(this.targetPath, backupPath);
        hasBackup = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      try {
        await fsp.rename(temporaryPath, this.targetPath);
      } catch (error) {
        if (hasBackup) await fsp.rename(backupPath, this.targetPath).catch(() => undefined);
        throw error;
      }
      if (hasBackup) await fsp.rm(backupPath, { force: true }).catch(() => undefined);
      return {
        currentVersion: downloadedVersion,
        latestVersion,
        updateAvailable: isYtDlpVersionOlder(downloadedVersion, latestVersion),
      };
    } finally {
      await fsp.rm(temporaryPath, { force: true }).catch(() => undefined);
      if (hasBackup) await fsp.rm(backupPath, { force: true }).catch(() => undefined);
      this.updating = false;
    }
  }
}
