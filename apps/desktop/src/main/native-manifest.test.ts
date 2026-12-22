import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXTENSION_ID } from '@downloader/shared';
import { writeNativeManifest } from './native-manifest';
import { getNativeManifestDirectory } from './paths';

describe('native messaging manifest', () => {
  it('pins the official extension origin', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-manifest-'));
    try {
      const manifestPath = await writeNativeManifest({
        hostExecutablePath: '/tmp/host launcher.sh',
        manifestDirectory: directory,
        platform: 'darwin',
      });
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as {
        path: string;
        allowed_origins: string[];
        type: string;
      };
      expect(manifest.path).toBe('/tmp/host launcher.sh');
      expect(manifest.type).toBe('stdio');
      expect(manifest.allowed_origins).toEqual([`chrome-extension://${EXTENSION_ID}/`]);
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  it('uses Edge-specific native messaging locations', () => {
    expect(getNativeManifestDirectory('darwin', '/Users/test', {}, 'edge')).toContain('Microsoft Edge');
    expect(getNativeManifestDirectory('win32', 'C:\\Users\\test', { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' }, 'edge'))
      .toContain(path.join('Microsoft', 'Edge', 'NativeMessagingHosts'));
  });
});
