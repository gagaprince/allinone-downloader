import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isYtDlpVersionOlder, YtDlpUpdater } from './yt-dlp-updater';

const directories: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

describe('yt-dlp version comparison', () => {
  it('compares date-based releases numerically', () => {
    expect(isYtDlpVersionOlder('2026.12.1', '2026.12.20')).toBe(true);
    expect(isYtDlpVersionOlder('2026.12.20', '2026.12.20')).toBe(false);
    expect(isYtDlpVersionOlder('2027.1.1', '2026.12.20')).toBe(false);
    expect(isYtDlpVersionOlder(undefined, '2026.12.20')).toBe(true);
  });
});

describe.runIf(process.platform === 'darwin')('yt-dlp independent updates', () => {
  it('downloads, verifies and installs a usable replacement without touching the bundled binary', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-updater-'));
    directories.push(directory);
    const oldExecutable = path.join(directory, 'old-yt-dlp');
    const targetPath = path.join(directory, 'user-bin', 'yt-dlp');
    const updatedScript = Buffer.from('#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "2099.01.02"\nfi\n');
    const digest = createHash('sha256').update(updatedScript).digest('hex');
    let currentExecutable = oldExecutable;

    await fsp.writeFile(oldExecutable, '#!/bin/sh\necho "2020.01.01"\n', { mode: 0o755 });

    const server = http.createServer((request, response) => {
      if (request.url === '/latest') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          tag_name: 'v2099.01.02',
          assets: [{
            name: 'yt-dlp_macos',
            browser_download_url: `${base}/yt-dlp`,
            digest: `sha256:${digest}`,
          }],
        }));
        return;
      }
      if (request.url === '/yt-dlp') {
        response.writeHead(200, { 'Content-Length': updatedScript.length });
        response.end(updatedScript);
        return;
      }
      response.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Invalid updater test server');
    const base = `http://127.0.0.1:${address.port}`;

    const updater = new YtDlpUpdater({
      targetPath,
      releaseUrl: `${base}/latest`,
      currentExecutable: () => currentExecutable,
    });

    await expect(updater.check()).resolves.toMatchObject({
      currentVersion: '2020.01.01',
      latestVersion: '2099.01.02',
      updateAvailable: true,
    });
    await expect(updater.update()).resolves.toMatchObject({
      currentVersion: '2099.01.02',
      updateAvailable: false,
    });
    expect((await fsp.stat(targetPath)).mode & 0o111).not.toBe(0);
    expect(await fsp.readFile(oldExecutable, 'utf8')).toContain('2020.01.01');

    currentExecutable = targetPath;
    await expect(updater.check()).resolves.toMatchObject({ updateAvailable: false });
  });
});
