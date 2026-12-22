import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadHlsRendition, parseHlsPlaylist } from './hls';

const directories: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

describe('HLS segment concurrency', () => {
  it('fetches segments in parallel but writes them in playlist order', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-hls-concurrency-'));
    directories.push(directory);
    const segmentCount = 8;
    let active = 0;
    let maximumActive = 0;

    const server = http.createServer(async (request, response) => {
      const index = Number(new URL(request.url || '/', 'http://127.0.0.1').pathname.match(/segment-(\d+)\.ts/)?.[1]);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
      const payload = `part-${index}`;
      response.writeHead(200, { 'Content-Length': Buffer.byteLength(payload) });
      response.end(payload);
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
    if (!address || typeof address === 'string') throw new Error('Invalid HLS test server');
    const base = `http://127.0.0.1:${address.port}`;
    const playlistText = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      ...Array.from({ length: segmentCount }, (_, index) => `#EXTINF:2.0,\n${base}/segment-${index}.ts`),
      '#EXT-X-ENDLIST',
    ].join('\n');
    const playlist = parseHlsPlaylist(playlistText, `${base}/index.m3u8`);
    const destination = path.join(directory, 'joined.ts');

    await downloadHlsRendition({ playlist, headers: {}, destination, concurrency: 4 });

    const expected = Array.from({ length: segmentCount }, (_, index) => `part-${index}`).join('');
    expect(await fsp.readFile(destination, 'utf8')).toBe(expected);
    expect(maximumActive).toBeGreaterThanOrEqual(2);
  });

  it('reuses completed segments after a failed download', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-hls-resume-'));
    directories.push(directory);
    let failSecondSegment = true;
    const requestsBySegment = new Map<number, number>();

    const server = http.createServer((request, response) => {
      const index = Number(new URL(request.url || '/', 'http://127.0.0.1').pathname.match(/segment-(\d+)\.ts/)?.[1]);
      requestsBySegment.set(index, (requestsBySegment.get(index) || 0) + 1);
      if (failSecondSegment && index === 1) {
        request.socket.destroy();
        return;
      }
      const payload = `part-${index}`;
      response.writeHead(200, { 'Content-Length': Buffer.byteLength(payload) });
      response.end(payload);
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
    if (!address || typeof address === 'string') throw new Error('Invalid HLS resume server');
    const base = `http://127.0.0.1:${address.port}`;
    const playlist = parseHlsPlaylist([
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:2.0,',
      `${base}/segment-0.ts`,
      '#EXTINF:2.0,',
      `${base}/segment-1.ts`,
      '#EXTINF:2.0,',
      `${base}/segment-2.ts`,
      '#EXT-X-ENDLIST',
    ].join('\n'), `${base}/index.m3u8`);
    const destination = path.join(directory, 'joined.ts');

    await expect(downloadHlsRendition({ playlist, headers: {}, destination })).rejects.toThrow();
    const state = JSON.parse(await fsp.readFile(`${destination}.resume.json`, 'utf8')) as {
      completedParts: number;
    };
    expect(state.completedParts).toBe(1);

    failSecondSegment = false;
    await downloadHlsRendition({ playlist, headers: {}, destination });
    expect(requestsBySegment.get(0)).toBe(1);
    expect(await fsp.readFile(destination, 'utf8')).toBe('part-0part-1part-2');
  });
});
