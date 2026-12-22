import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadToFile, fetchWithRetry, HttpDownloadError, safeHttpError } from './http';

const servers: http.Server[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid test server');
  return `http://127.0.0.1:${address.port}`;
}

describe('HTTP media downloader', () => {
  it('sends Referer, Cookie and User-Agent and writes bytes', async () => {
    const payload = Buffer.from('fake-mp4-content');
    const base = await startServer((request, response) => {
      if (request.headers.referer !== 'https://example.com/watch') {
        response.writeHead(403).end();
        return;
      }
      if (request.headers.cookie !== 'session=test') {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-http-'));
    const destination = path.join(directory, 'video.part');
    const result = await downloadToFile(`${base}/video.mp4?sig=secret`, destination, {
      headers: {
        referer: 'https://example.com/watch',
        cookie: 'session=test',
        'user-agent': 'downloader-test',
      },
    });
    expect(result.bytes).toBe(payload.length);
    expect(await fsp.readFile(destination)).toEqual(payload);
    directories.push(directory);
  });

  it('does not retry 403 and returns a user-facing error', async () => {
    let requests = 0;
    const base = await startServer((_request, response) => {
      requests += 1;
      response.writeHead(403).end();
    });
    await expect(fetchWithRetry(`${base}/expired.m3u8`, { retries: 3 })).rejects.toMatchObject({
      status: 403,
      retryable: false,
    } satisfies Partial<HttpDownloadError>);
    expect(requests).toBe(1);
  });

  it('resumes a partial MP4 with a Range request and appends bytes', async () => {
    const payload = Buffer.from('0123456789');
    let rangeHeader: string | undefined;
    const base = await startServer((request, response) => {
      rangeHeader = request.headers.range;
      if (rangeHeader !== 'bytes=4-') {
        response.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end();
        return;
      }
      response.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Length': payload.length - 4,
        'Content-Range': `bytes 4-${payload.length - 1}/${payload.length}`,
      });
      response.end(payload.subarray(4));
    });
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-http-resume-'));
    directories.push(directory);
    const destination = path.join(directory, 'video.part');
    await fsp.writeFile(destination, payload.subarray(0, 4));
    let startedBytes = 0;
    const result = await downloadToFile(`${base}/video.mp4`, destination, {
      resume: true,
      onStart: (bytes) => { startedBytes = bytes; },
    });

    expect(rangeHeader).toBe('bytes=4-');
    expect(startedBytes).toBe(4);
    expect(result.bytes).toBe(payload.length);
    expect(result.totalBytes).toBe(payload.length);
    expect(await fsp.readFile(destination)).toEqual(payload);
  });

  it('removes signed queries and credential values from unexpected errors', () => {
    const message = safeHttpError(
      new Error('request failed https://cdn.example.com/video.m3u8?signature=secret&expires=1 Cookie: session=secret; other=secret'),
    );
    expect(message).toContain('https://cdn.example.com/video.m3u8');
    expect(message).not.toContain('signature=secret');
    expect(message).not.toContain('session=secret');
    expect(message).not.toContain('other=secret');
  });
});
