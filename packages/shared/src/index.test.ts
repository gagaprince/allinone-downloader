import { describe, expect, it } from 'vitest';
import {
  cookiesToNetscape,
  detectMediaType,
  normalizeRequestHeaders,
  sanitizeFileName,
} from './index';

describe('shared protocol validation', () => {
  it('keeps only safe media request headers', () => {
    const headers = normalizeRequestHeaders({
      Referer: 'https://example.com/watch',
      Cookie: 'session=secret',
      Host: 'evil.example',
      'Content-Length': '999',
      'X-Executable': '/bin/sh',
      'User-Agent': 'test-agent\r\nX-Injected: yes',
    });
    expect(headers).toEqual({
      referer: 'https://example.com/watch',
      cookie: 'session=secret',
    });
  });

  it('detects HLS and MP4 from URLs and content types', () => {
    expect(detectMediaType('https://cdn.test/master.m3u8?token=abc')).toBe('hls');
    expect(detectMediaType('https://cdn.test/video', 'application/vnd.apple.mpegurl')).toBe('hls');
    expect(detectMediaType('https://cdn.test/movie.mp4?token=abc')).toBe('mp4');
    expect(detectMediaType('https://cdn.test/segment.m4s', 'video/iso.segment')).toBe('unknown');
  });

  it('exports browser cookies as Netscape records with HttpOnly and expiry flags', () => {
    const content = cookiesToNetscape([
      {
        domain: '.example.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        expirationDate: 4_102_444_800.9,
        name: 'session',
        value: 'secret',
      },
      {
        domain: 'cdn.example.com',
        hostOnly: true,
        path: '/media',
        secure: false,
        httpOnly: false,
        name: 'token',
        value: 'abc',
      },
      {
        domain: 'example.com',
        hostOnly: true,
        path: '/',
        secure: false,
        httpOnly: false,
        name: 'bad\tname',
        value: 'skip',
      },
    ]);

    expect(content).toContain('#HttpOnly_.example.com\tTRUE\t/\tTRUE\t4102444800\tsession\tsecret');
    expect(content).toContain('cdn.example.com\tFALSE\t/media\tFALSE\t0\ttoken\tabc');
    expect(content).not.toContain('bad\tname');
  });

  it('sanitizes cross-platform file names and traversal', () => {
    expect(sanitizeFileName('  我的视频 / .. \\ "完整版" . ')).not.toContain('/');
    expect(sanitizeFileName('../etc/passwd')).not.toContain('..');
    expect(sanitizeFileName('../../../etc/passwd').includes('/')).toBe(false);
    expect(sanitizeFileName('...')).toBe('video');
    expect(sanitizeFileName('CON')).toBe('_CON');
    expect(Array.from(sanitizeFileName('😀'.repeat(200))).length).toBeLessThanOrEqual(120);
  });
});
