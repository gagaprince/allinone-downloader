import { afterEach, describe, expect, it, vi } from 'vitest';
import { KuaishouPlatform, parseKuaishouRoomHtml } from './kuaishou';
import { LivePlatformRegistry } from './registry';

afterEach(() => {
  vi.unstubAllGlobals();
});

function pageHtml(playListItem: Record<string, unknown>): string {
  const state = {
    liveroom: {
      activeIndex: 0,
      playList: [playListItem],
    },
  };
  return `<script>window.__INITIAL_STATE__=${JSON.stringify(state)};(function(){var s;</script>`;
}

describe('KuaishouPlatform URL matching', () => {
  const platform = new KuaishouPlatform();

  it('normalizes stable /u and /profile room URLs', () => {
    expect(platform.match(new URL('https://live.kuaishou.com/u/anchor-1?fid=share'))).toMatchObject({
      roomId: 'anchor-1',
      canonicalUrl: 'https://live.kuaishou.com/u/anchor-1',
    });
    expect(platform.match(new URL('https://live.kuaishou.com/profile/anchor-2'))?.roomId).toBe('anchor-2');
  });

  it('accepts short links and www profile pages', () => {
    expect(platform.match(new URL('https://v.kuaishou.com/abc123'))).toEqual({});
    expect(platform.match(new URL('https://www.kuaishou.com/profile/anchor-3'))).toMatchObject({
      roomId: 'anchor-3',
    });
    expect(platform.match(new URL('https://www.xiaohongshu.com/user/profile/anchor-3'))).toBeUndefined();
  });

  it('works through share-text registry matching', () => {
    const registry = new LivePlatformRegistry();
    registry.register(platform);
    const result = registry.match('快手直播 https://live.kuaishou.com/u/anchor-1?from=share 快来');
    expect(result.adapter.id).toBe('kuaishou');
    expect(result.match.roomId).toBe('anchor-1');
  });
});

describe('parseKuaishouRoomHtml', () => {
  it('parses H.264 representations and prefers compatible high-bitrate FLV streams', () => {
    const snapshot = parseKuaishouRoomHtml(pageHtml({
      author: { name: '测试主播', id: 'author-1' },
      isLiving: true,
      errorType: null,
      liveStream: {
        caption: '今晚直播',
        playUrls: {
          h265: {
            adaptationSet: {
              representation: [
                { url: 'https://pull.example.com/hevc-high.flv', bitrate: 8000 },
              ],
            },
          },
          h264: {
            adaptationSet: {
              representation: [
                { url: 'https://pull.example.com/hd.flv?sign=1', bitrate: 3000 },
                { url: 'https://pull.example.com/sd.flv?sign=2', bitrate: 1000 },
              ],
            },
          },
        },
      },
    }), 'anchor-1');

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.roomId).toBe('anchor-1');
    expect(snapshot.anchorName).toBe('测试主播');
    expect(snapshot.roomTitle).toBe('今晚直播');
    expect(snapshot.streams[0]).toMatchObject({
      protocol: 'flv',
      url: 'https://pull.example.com/hd.flv?sign=1',
      bitrate: 3000,
      videoCodec: 'h264',
    });
    expect(snapshot.streams.some((stream) => stream.url.includes('/hevc-high.flv'))).toBe(true);
  });

  it('parses an offline room with author data', () => {
    const snapshot = parseKuaishouRoomHtml(pageHtml({
      author: { name: '离线主播', id: 'author-1' },
      liveStream: {},
      isLiving: false,
      errorType: null,
    }));

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.anchorName).toBe('离线主播');
    expect(snapshot.streams).toEqual([]);
  });

  it('treats request-frequency errorType as risk control instead of offline', () => {
    expect(() => parseKuaishouRoomHtml(pageHtml({
      author: {},
      liveStream: {},
      isLiving: false,
      errorType: {
        type: 2,
        title: '请求过快，请稍后重试',
        content: '浏览其他内容',
      },
    }))).toThrow(/请求过快/);
  });

  it('does not interpret an empty author and liveStream as a normal offline room', () => {
    expect(() => parseKuaishouRoomHtml(pageHtml({
      author: {},
      liveStream: {},
      isLiving: false,
    }))).toThrow(/没有返回主播信息/);
  });

  it('distinguishes malformed page data from a missing room', () => {
    expect(() => parseKuaishouRoomHtml('<html>unexpected</html>')).toThrow(/页面结构/);
    expect(() => parseKuaishouRoomHtml(pageHtml({
      author: { name: '主播' },
      isLiving: false,
    }))).toThrow(/liveStream/);
  });

  it('uses the author id from a redirected short-video page to try the live profile', async () => {
    const redirected = new Response('<html>short video page</html>');
    Object.defineProperty(redirected, 'url', {
      value: 'https://www.kuaishou.com/short-video/abc?userId=author-9',
    });
    const profile = new Response(pageHtml({
      author: { name: '跳转主播', id: 'author-9' },
      liveStream: {},
      isLiving: false,
      errorType: null,
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(profile);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new KuaishouPlatform().resolve({
      inputUrl: 'https://v.kuaishou.com/abc',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.roomId).toBe('author-9');
    expect(snapshot.anchorName).toBe('跳转主播');
    expect(snapshot.canonicalUrl).toBe('https://live.kuaishou.com/u/author-9');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://live.kuaishou.com/u/author-9');
  });
});
