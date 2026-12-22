import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findFfmpeg } from './binaries';
import { extractAudioToM4a, runFfmpeg, mergeHlsMedia } from './ffmpeg';
import { ProgressTracker } from './progress';
import { downloadHlsRendition, downloadHlsSubtitle, resolveHls } from './hls';

const ffmpegAvailable = Boolean(findFfmpeg());
const directories: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

async function startMediaServer(root: string): Promise<string> {
  const server = http.createServer(async (request, response) => {
    if (request.headers.referer !== 'https://player.example/watch' || request.headers.cookie !== 'session=integration') {
      response.writeHead(403).end('forbidden');
      return;
    }
    try {
      const pathname = decodeURIComponent(new URL(request.url || '/', 'http://127.0.0.1').pathname);
      const filePath = path.resolve(root, `.${pathname}`);
      if (!filePath.startsWith(`${root}${path.sep}`)) {
        response.writeHead(400).end();
        return;
      }
      const data = await fsp.readFile(filePath);
      const contentType = filePath.endsWith('.m3u8')
        ? 'application/vnd.apple.mpegurl'
        : filePath.endsWith('.ts')
          ? 'video/mp2t'
          : 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length });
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
  if (!address || typeof address === 'string') throw new Error('Invalid media server');
  return `http://127.0.0.1:${address.port}`;
}

const describeWithFfmpeg = ffmpegAvailable ? describe : describe.skip;

describeWithFfmpeg('HLS download and FFmpeg merge integration', () => {
  it('downloads AES-128 video, AAC audio and WebVTT subtitles and produces valid MP4', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-hls-e2e-'));
    directories.push(root);
    await fsp.mkdir(path.join(root, 'video'), { recursive: true });
    await fsp.mkdir(path.join(root, 'audio'), { recursive: true });
    await fsp.mkdir(path.join(root, 'subtitles'), { recursive: true });
    const base = await startMediaServer(root);
    const key = Buffer.from('0123456789abcdef');
    await fsp.writeFile(path.join(root, 'key.bin'), key);
    const keyInfo = path.join(root, 'keyinfo.txt');
    await fsp.writeFile(keyInfo, `${base}/key.bin\n${path.join(root, 'key.bin')}\n`);

    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'testsrc2=duration=6:size=640x360:rate=24',
      '-an',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p',
      '-g', '24',
      '-keyint_min', '24',
      '-sc_threshold', '0',
      '-hls_time', '2',
      '-hls_list_size', '0',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(root, 'video', 'segment%03d.ts'),
      '-hls_key_info_file', keyInfo,
      path.join(root, 'video', 'index.m3u8'),
    ]);
    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=6',
      '-vn',
      '-c:a', 'aac',
      '-hls_time', '2',
      '-hls_list_size', '0',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(root, 'audio', 'segment%03d.ts'),
      path.join(root, 'audio', 'index.m3u8'),
    ]);
    await fsp.writeFile(path.join(root, 'master.m3u8'), `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Integration AAC",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="subtitles/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"
video/index.m3u8
`);
    await fsp.writeFile(path.join(root, 'subtitles', 'segment0.vtt'), `WEBVTT

00:00:00.500 --> 00:00:01.500
集成字幕一
`);
    await fsp.writeFile(path.join(root, 'subtitles', 'segment1.vtt'), `WEBVTT

00:00:00.250 --> 00:00:01.250
集成字幕二
`);
    await fsp.writeFile(path.join(root, 'subtitles', 'index.m3u8'), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:2.0,
segment0.vtt
#EXTINF:2.0,
segment1.vtt
#EXT-X-ENDLIST
`);

    const headers = {
      referer: 'https://player.example/watch',
      cookie: 'session=integration',
      'user-agent': 'downloader-integration-test',
    };
    const selected = await resolveHls(`${base}/master.m3u8`, headers, 'best', undefined, true);
    expect(selected.playlist.segments.length).toBeGreaterThanOrEqual(2);
    expect(selected.audioPlaylist?.segments.length).toBeGreaterThanOrEqual(2);
    expect(selected.subtitlePlaylist?.segments).toHaveLength(2);

    const tracker = new ProgressTracker(
      undefined,
      selected.playlist.segments.length + (selected.audioPlaylist?.segments.length || 0),
    );
    const work = path.join(root, 'work');
    await fsp.mkdir(work, { recursive: true });
    const videoPath = await downloadHlsRendition({
      playlist: selected.playlist,
      headers,
      destination: path.join(work, 'video.ts'),
      progress: tracker,
    });
    const audioPath = await downloadHlsRendition({
      playlist: selected.audioPlaylist!,
      headers,
      destination: path.join(work, 'audio.ts'),
      progress: tracker,
    });
    expect(tracker.snapshot(true).segmentsCompleted).toBe(tracker.snapshot(true).segmentsTotal);

    const subtitlePath = await downloadHlsSubtitle({
      playlist: selected.subtitlePlaylist!,
      headers,
      destination: path.join(work, 'subtitle.srt'),
    });
    const subtitleText = await fsp.readFile(subtitlePath, 'utf8');
    expect(subtitleText).toContain('00:00:02,250 --> 00:00:03,250');

    const merged = await mergeHlsMedia({
      videoPath,
      audioPath,
      subtitlePath,
      outputDirectory: work,
      outputStem: 'merged',
    });
    const stat = await fsp.stat(merged.path);
    expect(stat.size).toBeGreaterThan(10_000);
    await runFfmpeg(['-i', merged.path, '-f', 'null', '-']);
    const extractedSubtitle = path.join(work, 'extracted.srt');
    await runFfmpeg(['-y', '-i', merged.path, '-map', '0:s:0', '-f', 'srt', extractedSubtitle]);
    expect(await fsp.readFile(extractedSubtitle, 'utf8')).toContain('集成字幕二');

    const audioOnlyPath = path.join(work, 'audio-only.m4a');
    await extractAudioToM4a(audioPath, audioOnlyPath);
    const audioStat = await fsp.stat(audioOnlyPath);
    expect(audioStat.size).toBeGreaterThan(1_000);
    await runFfmpeg(['-i', audioOnlyPath, '-f', 'null', '-']);
  }, 90_000);
});
