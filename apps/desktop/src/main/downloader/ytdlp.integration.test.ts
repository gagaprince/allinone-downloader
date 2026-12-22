import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findFfmpeg, findYtDlp } from './binaries';
import { runFfmpeg } from './ffmpeg';
import { downloadWithYtDlp } from './ytdlp';

const ytDlpAvailable = Boolean(findYtDlp() && findFfmpeg());
const directories: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

const describeWithYtDlp = ytDlpAvailable ? describe : describe.skip;

describeWithYtDlp('yt-dlp download and FFmpeg merge integration', () => {
  it('downloads separate HLS video and audio and merges them with bundled FFmpeg', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-ytdlp-e2e-'));
    directories.push(root);
    await fsp.mkdir(path.join(root, 'video'), { recursive: true });
    await fsp.mkdir(path.join(root, 'audio'), { recursive: true });

    const server = http.createServer(async (request, response) => {
      try {
        const pathname = decodeURIComponent(new URL(request.url || '/', 'http://127.0.0.1').pathname);
        const filePath = path.resolve(root, `.${pathname}`);
        if (!filePath.startsWith(`${root}${path.sep}`)) {
          response.writeHead(400).end();
          return;
        }
        const data = await fsp.readFile(filePath);
        response.writeHead(200, { 'Content-Length': data.length });
        response.end(data);
      } catch {
        response.writeHead(404).end();
      }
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
    if (!address || typeof address === 'string') throw new Error('Invalid yt-dlp test server');
    const base = `http://127.0.0.1:${address.port}`;

    await runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=640x360:rate=24',
      '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-g', '24', '-hls_time', '2', '-hls_list_size', '0',
      '-hls_segment_filename', path.join(root, 'video', 'segment%03d.ts'),
      path.join(root, 'video', 'index.m3u8'),
    ]);
    await runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=4',
      '-vn', '-c:a', 'aac', '-hls_time', '2', '-hls_list_size', '0',
      '-hls_segment_filename', path.join(root, 'audio', 'segment%03d.ts'),
      path.join(root, 'audio', 'index.m3u8'),
    ]);
    await fsp.writeFile(path.join(root, 'master.m3u8'), `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Integration AAC",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="audio"
video/index.m3u8
`);

    const progressValues: number[] = [];
    const workDirectory = path.join(root, 'work');
    const downloaded = await downloadWithYtDlp({
      pageUrl: `${base}/master.m3u8`,
      quality: 'best',
      downloadSubtitles: true,
      workDirectory,
      onProgress: (progress) => progressValues.push(progress.downloadedBytes),
    });

    expect(['.mkv', '.mp4']).toContain(path.extname(downloaded).toLowerCase());
    const stat = await fsp.stat(downloaded);
    expect(stat.size).toBeGreaterThan(10_000);
    expect(progressValues.length).toBeGreaterThan(0);
    await runFfmpeg(['-i', downloaded, '-f', 'null', '-']);
  }, 120_000);
});
