import path from 'node:path';
import { QualityPreference } from '@downloader/shared';
import { readJsonFile, writeJsonFileAtomic } from './storage';
import { getSettingsFilePath, getUserDataDirectory } from './paths';
import { defaultProxyFromEnvironment, normalizeProxyUrl } from './network-proxy';

export interface AppSettings {
  outputDirectory: string;
  lastTaskOutputDirectory: string;
  lastLiveOutputDirectory: string;
  authorizedDirectories: string[];
  preferredQuality: QualityPreference;
  maxConcurrentDownloads: number;
  proxyUrl: string;
}

function normalizedForComparison(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isDirectoryAuthorized(directory: string, authorized: string[]): boolean {
  if (!path.isAbsolute(directory)) return false;
  const candidate = normalizedForComparison(directory);
  return authorized.some((root) => {
    const normalizedRoot = normalizedForComparison(root);
    return candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}${path.sep}`);
  });
}

export class SettingsStore {
  private settings: AppSettings | undefined;

  constructor(
    private readonly filePath: string,
    private readonly initialDownloadsDirectory: string,
  ) {}

  async initialize(): Promise<AppSettings> {
    const existing = await readJsonFile<Partial<AppSettings>>(this.filePath);
    const outputDirectory = existing?.outputDirectory || this.initialDownloadsDirectory;
    const authorized = Array.isArray(existing?.authorizedDirectories)
      ? existing.authorizedDirectories.filter((item): item is string => typeof item === 'string')
      : [];
    const authorizedDirectories = Array.from(new Set([outputDirectory, ...authorized]));
    const lastTaskOutputDirectory = existing?.lastTaskOutputDirectory
      && isDirectoryAuthorized(existing.lastTaskOutputDirectory, authorizedDirectories)
      ? existing.lastTaskOutputDirectory
      : outputDirectory;
    const lastLiveOutputDirectory = existing?.lastLiveOutputDirectory
      && isDirectoryAuthorized(existing.lastLiveOutputDirectory, authorizedDirectories)
      ? existing.lastLiveOutputDirectory
      : outputDirectory;
    const settings: AppSettings = {
      outputDirectory,
      lastTaskOutputDirectory,
      lastLiveOutputDirectory,
      authorizedDirectories,
      preferredQuality: existing?.preferredQuality || 'best',
      maxConcurrentDownloads: 1,
      proxyUrl: normalizeProxyUrl(
        existing?.proxyUrl === undefined ? defaultProxyFromEnvironment() : existing.proxyUrl,
      ),
    };
    this.settings = settings;
    await this.save(settings);
    return settings;
  }

  get value(): AppSettings {
    if (!this.settings) throw new Error('Settings are not initialized');
    return this.settings;
  }

  async update(
    patch: Partial<Pick<AppSettings, 'preferredQuality' | 'outputDirectory' | 'proxyUrl'>>,
  ): Promise<AppSettings> {
    const next = { ...this.value };
    if (patch.preferredQuality) next.preferredQuality = patch.preferredQuality;
    if (patch.proxyUrl !== undefined) next.proxyUrl = normalizeProxyUrl(patch.proxyUrl);
    if (patch.outputDirectory) {
      if (!path.isAbsolute(patch.outputDirectory)) throw new Error('保存目录必须是绝对路径');
      next.outputDirectory = patch.outputDirectory;
      next.lastTaskOutputDirectory = patch.outputDirectory;
      next.lastLiveOutputDirectory = patch.outputDirectory;
      next.authorizedDirectories = Array.from(
        new Set([...next.authorizedDirectories, patch.outputDirectory]),
      );
    }
    next.maxConcurrentDownloads = 1;
    this.settings = next;
    await this.save(next);
    return next;
  }

  authorizeDirectory(directory: string): AppSettings {
    if (!path.isAbsolute(directory)) throw new Error('目录必须是绝对路径');
    this.value.authorizedDirectories = Array.from(
      new Set([...this.value.authorizedDirectories, directory]),
    );
    void this.save(this.value);
    return this.value;
  }

  async rememberOutputDirectory(purpose: 'task' | 'live', requested: string): Promise<void> {
    const directory = this.resolveOutputDirectory(requested);
    const key = purpose === 'live' ? 'lastLiveOutputDirectory' : 'lastTaskOutputDirectory';
    if (this.value[key] === directory) return;
    this.value[key] = directory;
    await this.save(this.value);
  }

  resolveOutputDirectory(requested?: string): string {
    if (!requested) return this.value.outputDirectory;
    if (!isDirectoryAuthorized(requested, this.value.authorizedDirectories)) {
      throw new Error('保存目录尚未授权');
    }
    return path.resolve(requested);
  }

  private async save(settings: AppSettings): Promise<void> {
    await writeJsonFileAtomic(this.filePath, settings);
  }
}

export function createSettingsStore(downloadsDirectory: string): SettingsStore {
  return new SettingsStore(getSettingsFilePath(), downloadsDirectory);
}

export function getDefaultUserDataDirectory(): string {
  return getUserDataDirectory();
}
