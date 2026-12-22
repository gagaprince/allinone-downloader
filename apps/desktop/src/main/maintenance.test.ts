import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupLocalData } from './maintenance';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

describe('local data cleanup', () => {
  it('requires confirmation and removes only known application state', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-cleanup-'));
    directories.push(root);
    const dataDirectory = path.join(root, 'data');
    const manifestPath = path.join(root, 'native-manifest.json');
    const edgeManifestPath = path.join(root, 'edge-native-manifest.json');
    await fsp.mkdir(path.join(dataDirectory, 'bin'), { recursive: true });
    await Promise.all([
      fsp.writeFile(path.join(dataDirectory, 'cookies.enc'), 'secret'),
      fsp.writeFile(path.join(dataDirectory, 'tasks.json'), '{}'),
      fsp.writeFile(path.join(dataDirectory, 'keep.mp4'), 'video'),
      fsp.writeFile(path.join(dataDirectory, 'bin', 'yt-dlp'), 'binary'),
      fsp.writeFile(manifestPath, '{}'),
      fsp.writeFile(edgeManifestPath, '{}'),
    ]);

    await expect(cleanupLocalData()).rejects.toThrow('确认清理');
    await cleanupLocalData({
      confirmed: true,
      userDataDirectory: dataDirectory,
      manifestPath,
      edgeManifestPath,
      platform: 'darwin',
    });

    await expect(fsp.access(path.join(dataDirectory, 'cookies.enc'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(path.join(dataDirectory, 'tasks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(path.join(dataDirectory, 'bin'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(edgeManifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fsp.readFile(path.join(dataDirectory, 'keep.mp4'), 'utf8')).toBe('video');
  });
});
