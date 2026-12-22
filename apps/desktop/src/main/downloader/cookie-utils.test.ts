import type { DownloadTask } from '@downloader/shared';
import { describe, expect, it } from 'vitest';
import {
  cookiesFromHeader,
  cookieHeaderForUrl,
  countNetscapeCookies,
  parseNetscapeCookies,
  publicTask,
  redactTaskForStorage,
} from './cookie-utils';

const NETSCAPE = [
  '# Netscape HTTP Cookie File',
  '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t4102444800\tsession\tsecret-one',
  'cdn.example.com\tFALSE\t/media\tTRUE\t0\tmedia\tsecret-two',
  '.other.example\tTRUE\t/\tFALSE\t0\tother\tsecret-three',
  'expired.example\tFALSE\t/\tFALSE\t1\told\tsecret-four',
].join('\n');

function taskWithHeaders(headers: Record<string, string>): DownloadTask {
  return {
    id: 'task-1',
    sourcePageUrl: 'https://example.com/watch',
    pageTitle: '测试',
    mediaType: 'mp4',
    requestHeaders: headers,
    preferredQuality: 'best',
    outputDirectory: '/tmp/downloads',
    status: 'downloading',
    progress: { downloadedBytes: 1 },
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  };
}

describe('cookie utilities', () => {
  it('counts and parses Netscape records including HttpOnly prefixes', () => {
    expect(countNetscapeCookies(NETSCAPE)).toBe(4);
    const cookies = parseNetscapeCookies(NETSCAPE);
    expect(cookies[0]).toMatchObject({
      domain: 'example.com',
      includeSubdomains: true,
      secure: true,
      name: 'session',
      value: 'secret-one',
    });
    expect(countNetscapeCookies('# comment\n\nnot-a-cookie')).toBe(0);
  });

  it('selects cookies by domain, path, secure flag and expiry', () => {
    expect(cookieHeaderForUrl(NETSCAPE, 'https://watch.example.com/media/video.m3u8')).toContain('session=secret-one');
    expect(cookieHeaderForUrl(NETSCAPE, 'https://cdn.example.com/media/segment.ts')).toBe(
      'media=secret-two; session=secret-one',
    );
    expect(cookieHeaderForUrl(NETSCAPE, 'https://cdn.example.com/private/segment.ts')).toBe('session=secret-one');
    expect(cookieHeaderForUrl(NETSCAPE, 'http://watch.example.com/')).toBeUndefined();
    expect(cookieHeaderForUrl(NETSCAPE, 'https://other.example.net/')).toBeUndefined();
    expect(cookieHeaderForUrl(NETSCAPE, 'file:///tmp/video.mp4')).toBeUndefined();
    expect(cookieHeaderForUrl(NETSCAPE, 'http://expired.example/', 2)).toBeUndefined();
  });

  it('converts a request Cookie header into a temporary Netscape file', () => {
    const content = cookiesFromHeader('https://example.com/watch', 'a=1; b=two; invalid');
    expect(content).toContain('example.com\tFALSE');
    expect(content).toContain('a\t1');
    expect(content).toContain('b\ttwo');
    expect(cookiesFromHeader('not a url', 'a=1')).toBeUndefined();
    expect(cookiesFromHeader('https://example.com/', undefined)).toBeUndefined();
  });

  it('redacts persisted secrets without mutating the active task and hides all headers publicly', () => {
    const task = taskWithHeaders({ Cookie: 'session=secret', authorization: 'Bearer secret', referer: 'https://example.com/' });
    const stored = redactTaskForStorage(task);
    const visible = publicTask(task);

    expect(stored.requestHeaders).toEqual({ referer: 'https://example.com/' });
    expect(task.requestHeaders.Cookie).toBe('session=secret');
    expect(visible.requestHeaders).toEqual({});
    expect(task.requestHeaders.Cookie).toBe('session=secret');
  });
});
