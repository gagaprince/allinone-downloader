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

  it('parses the mobile H5 share INIT_STATE shape', () => {
    const html = `<script>window.INIT_STATE=${JSON.stringify({
      route: {
        liveStream: {
          living: true,
          caption: 'H5 直播标题',
          liveStreamId: 'room-h5',
          user: { user_id: 2598053690, user_name: 'H5 主播' },
          playUrls: [
            { url: 'https://pull.example.com/h5-high.flv?sign=1', bitrate: 2000, codec: 'AVC' },
            { url: 'https://pull.example.com/h5-low.flv?sign=2', bitrate: 800, codec: 'AVC' },
          ],
        },
      },
    })}</script>`;

    const snapshot = parseKuaishouRoomHtml(html, 'room-h5');

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.roomId).toBe('room-h5');
    expect(snapshot.anchorName).toBe('H5 主播');
    expect(snapshot.roomTitle).toBe('H5 直播标题');
    expect(snapshot.streams[0]?.url).toBe('https://pull.example.com/h5-high.flv?sign=1');
  });

  it('resolves v.kuaishou short links through the mobile H5 share page', async () => {
    const h5Html = `<script>window.INIT_STATE=${JSON.stringify({
      route: {
        liveStream: {
          living: true,
          caption: '短链直播',
          user: { user_id: 2598053690, user_name: '快手短链主播' },
          playUrls: [{ url: 'https://pull.example.com/short.flv?sign=abc', bitrate: 1200 }],
        },
      },
    })}</script>`;
    const mobilePage = new Response(h5Html);
    Object.defineProperty(mobilePage, 'url', {
      value: 'https://v.m.chenzhongtech.com/fw/live/room-short?userId=2598053690&shareToken=token',
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(mobilePage);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new KuaishouPlatform().resolve({
      inputUrl: 'https://v.kuaishou.com/K14KZIdx',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.roomId).toBe('room-short');
    expect(snapshot.anchorName).toBe('快手短链主播');
    expect(snapshot.canonicalUrl).toBe('https://live.kuaishou.com/u/room-short');
    expect(snapshot.streams[0]?.url).toContain('/short.flv');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = requestInit.headers as Record<string, string>;
    expect(headers['user-agent']).toContain('iPhone');
  });

  it('cleans share text that was percent-encoded into the short-link path', async () => {
    const h5Html = `<script>window.INIT_STATE=${JSON.stringify({
      route: {
        liveStream: {
          living: true,
          caption: '编码短链直播',
          user: { user_id: 2598053690, user_name: '编码短链主播' },
          playUrls: [{ url: 'https://pull.example.com/encoded.flv?sign=abc', bitrate: 1200 }],
        },
      },
    })}</script>`;
    const mobilePage = new Response(h5Html);
    Object.defineProperty(mobilePage, 'url', {
      value: 'https://v.m.chenzhongtech.com/fw/live/room-clean?userId=2598053690',
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(mobilePage);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new KuaishouPlatform().resolve({
      inputUrl: 'https://v.kuaishou.com/K14KZIdx%20KS.%E4%B8%9C%E6%96%B9%E8%B1%AB',
      canonicalUrl: 'https://v.kuaishou.com/K14KZIdx%20KS.%E4%B8%9C%E6%96%B9%E8%B1%AB',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://v.kuaishou.com/K14KZIdx');
    expect(snapshot.roomId).toBe('room-clean');
    expect(snapshot.anchorName).toBe('编码短链主播');
    expect(snapshot.canonicalUrl).toBe('https://live.kuaishou.com/u/room-clean');
  });

  it('keeps monitoring with the mobile short link when canonical URL is the risk-controlled desktop page', async () => {
    const h5Html = `<script>window.INIT_STATE=${JSON.stringify({
      route: {
        liveStream: {
          living: true,
          caption: '监控继续走移动分享页',
          user: { user_id: 2598053690, user_name: '移动端主播' },
          playUrls: [{ url: 'https://pull.example.com/mobile-monitor.flv?sign=abc', bitrate: 1200 }],
        },
      },
    })}</script>`;
    const mobilePage = new Response(h5Html);
    Object.defineProperty(mobilePage, 'url', {
      value: 'https://v.m.chenzhongtech.com/fw/live/room-clean?userId=2598053690',
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(mobilePage);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new KuaishouPlatform().resolve({
      inputUrl: 'https://v.kuaishou.com/K14KZIdx%20KS.%E4%B8%9C%E6%96%B9%E8%B1%AB%E7%9A%84%E7%9B%B4%E6%92%AD',
      canonicalUrl: 'https://live.kuaishou.com/u/room-clean',
      roomId: 'room-clean',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://v.kuaishou.com/K14KZIdx');
    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = requestInit.headers as Record<string, string>;
    expect(headers['user-agent']).toContain('iPhone');
    expect(snapshot.roomId).toBe('room-clean');
    expect(snapshot.anchorName).toBe('移动端主播');
    expect(snapshot.canonicalUrl).toBe('https://live.kuaishou.com/u/room-clean');
  });
});
