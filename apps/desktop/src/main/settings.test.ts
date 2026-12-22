import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore, isDirectoryAuthorized } from './settings';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

describe('output directory authorization', () => {
  it('allows only the configured directory and its children', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-settings-'));
    directories.push(root);
    const downloads = path.join(root, 'Downloads');
    await fsp.mkdir(downloads);
    const settings = new SettingsStore(path.join(root, 'settings.json'), downloads);
    await settings.initialize();

    expect(settings.resolveOutputDirectory(undefined)).toBe(downloads);
    expect(settings.resolveOutputDirectory(path.join(downloads, 'Video'))).toBe(path.join(downloads, 'Video'));
    expect(() => settings.resolveOutputDirectory(path.join(root, 'Outside'))).toThrow(/尚未授权/);
    expect(() => settings.resolveOutputDirectory(path.join(downloads, '..', 'Outside'))).toThrow(/尚未授权/);
    expect(isDirectoryAuthorized(downloads, [downloads])).toBe(true);
  });
});
