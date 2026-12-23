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

  it('remembers separate last-used task and live directories across restarts', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-settings-'));
    directories.push(root);
    const downloads = path.join(root, 'Downloads');
    await fsp.mkdir(downloads);
    const filePath = path.join(root, 'settings.json');
    const settings = new SettingsStore(filePath, downloads);
    await settings.initialize();

    expect(settings.value.lastTaskOutputDirectory).toBe(downloads);
    expect(settings.value.lastLiveOutputDirectory).toBe(downloads);

    const taskDirectory = path.join(downloads, 'Videos');
    const liveDirectory = path.join(downloads, 'Live');
    settings.authorizeDirectory(taskDirectory);
    settings.authorizeDirectory(liveDirectory);
    await settings.rememberOutputDirectory('task', taskDirectory);
    await settings.rememberOutputDirectory('live', liveDirectory);

    const restored = new SettingsStore(filePath, downloads);
    await restored.initialize();
    expect(restored.value.lastTaskOutputDirectory).toBe(taskDirectory);
    expect(restored.value.lastLiveOutputDirectory).toBe(liveDirectory);

    const newDefault = path.join(root, 'NewDefault');
    await restored.update({ outputDirectory: newDefault });
    expect(restored.value.lastTaskOutputDirectory).toBe(newDefault);
    expect(restored.value.lastLiveOutputDirectory).toBe(newDefault);
  });
});
