import { afterEach, describe, expect, it, vi } from 'vitest';
import { RednotePlatform, parseRednoteRoomHtml } from './rednote';

afterEach(() => {
  vi.unstubAllGlobals();
});

function pageHtml(state: Record<string, unknown>): string {
  return `<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`;
}

function profileState(): Record<string, unknown> {
  return {
    user: {
      userPageData: {
        basicInfo: {
          userId: 'user-1',
          nickname: '小红书主播',
        },
      },
    },
  };
}

function liveState(title = '正在直播'): Record<string, unknown> {
  const deeplink = `xhsdiscover://live?${new URLSearchParams({
    host_nickname: '直播主播',
    flvUrl: 'https://sns-video.example.com/live/room-abc.flv?sign=secret',
  }).toString()}`;
  return {
    liveStream: {
      liveStatus: 'success',
      roomData: {
        roomInfo: {
          roomTitle: title,
          deeplink,
        },
      },
    },
  };
}

describe('RednotePlatform URL matching', () => {
  const platform = new RednotePlatform();

  it('preserves xsec token and other profile query parameters', () => {
    const input = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123&xsec_source=pc_search';
    const match = platform.match(new URL(input));
    expect(match?.roomId).toBe('user-1');
    expect(match?.canonicalUrl).toBe(input);
  });

  it('accepts short links and direct live room URLs', () => {
    expect(platform.match(new URL('https://xhslink.com/a/abc123'))).toEqual({});
    expect(platform.match(new URL('https://www.xiaohongshu.com/hina/livestream/room-1?appuid=user-9'))).toMatchObject({
      roomId: 'user-9',
    });
    expect(platform.match(new URL('https://www.xiaohongshu.com/explore/note-1'))).toBeUndefined();
  });
});

describe('parseRednoteRoomHtml', () => {
  it('extracts anchor and FLV/HLS streams from the live deeplink', () => {
    const snapshot = parseRednoteRoomHtml(pageHtml(liveState()), 'user-1');

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.roomId).toBe('user-1');
    expect(snapshot.anchorName).toBe('直播主播');
    expect(snapshot.roomTitle).toBe('正在直播');
    expect(snapshot.streams).toMatchObject([
      {
        protocol: 'flv',
        url: 'http://live-source-play.xhscdn.com/live/room-abc.flv',
      },
      {
        protocol: 'hls',
        url: 'http://live-source-play.xhscdn.com/live/room-abc.m3u8',
      },
    ]);
  });

  it('normalizes undefined in initial state and parses a valid offline profile', () => {
    const json = JSON.stringify(profileState()).replace('"user":', '"liveStream":undefined,"user":');
    const snapshot = parseRednoteRoomHtml(
      `<script>window.__INITIAL_STATE__=${json}</script>`,
      'user-1',
    );

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.anchorName).toBe('小红书主播');
    expect(snapshot.roomId).toBe('user-1');
  });

  it('classifies replay titles as offline even when liveStatus is success', () => {
    const snapshot = parseRednoteRoomHtml(pageHtml(liveState('直播回放：精彩瞬间')));
    expect(snapshot.isLive).toBe(false);
    expect(snapshot.offlineReason).toBe('replay');
    expect(snapshot.streams).toEqual([]);
  });

  it('recognizes the login page separately from a parse change', () => {
    expect(() => parseRednoteRoomHtml('<html><script src="/formula-static/fe-login/index.js"></script></html>'))
      .toThrow(/要求登录/);
  });

  it('does not mistake an empty profile response for a confirmed offline state', () => {
    expect(() => parseRednoteRoomHtml(pageHtml({ user: { userPageData: {} } }), 'user-1'))
      .toThrow(/没有返回主播资料/);
    expect(() => parseRednoteRoomHtml(pageHtml({}))).toThrow(/一次性分享短链可能已过期/);
  });

  it('retries a rejected mobile request with the desktop page', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
      .mockResolvedValueOnce(new Response(pageHtml(profileState())));
    vi.stubGlobal('fetch', fetchMock);
    const platform = new RednotePlatform();
    const inputUrl = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123';
    const match = platform.match(new URL(inputUrl));

    const snapshot = await platform.resolve({
      inputUrl,
      canonicalUrl: match?.canonicalUrl,
      roomId: match?.roomId,
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.anchorName).toBe('小红书主播');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('records the resolved profile URL as a fallback', async () => {
    const finalUrl = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123&xsec_source=pc_share';
    const response = new Response(pageHtml(profileState()));
    Object.defineProperty(response, 'url', { value: finalUrl });
    const fetchMock = vi.fn().mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new RednotePlatform().resolve({
      inputUrl: 'https://xhslink.com/o/one-time',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.canonicalUrl).toBe(finalUrl);
    expect(snapshot.roomId).toBe('user-1');
  });

  it('checks the original share entry first even when a canonical profile is saved', async () => {
    const inputUrl = 'https://xhslink.com/o/one-time';
    const canonicalUrl = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123';
    const finalUrl = 'https://www.xiaohongshu.com/livestream/dynpath/room-abc?host_id=user-1&xsec_token=token-456';
    const response = new Response(pageHtml(liveState()));
    Object.defineProperty(response, 'url', { value: finalUrl });
    const fetchMock = vi.fn().mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new RednotePlatform().resolve({
      inputUrl,
      canonicalUrl,
      roomId: 'user-1',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.streams).toHaveLength(2);
    expect(snapshot.canonicalUrl).toBe(canonicalUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(inputUrl);
  });

  it('uses the canonical entry to confirm live status when the original entry is offline', async () => {
    const inputUrl = 'https://xhslink.com/o/one-time';
    const canonicalUrl = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      return new Response(pageHtml(target === inputUrl ? profileState() : liveState()));
    });
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new RednotePlatform().resolve({
      inputUrl,
      canonicalUrl,
      roomId: 'user-1',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.isLive).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not hide an unresolved original entry behind an offline canonical page', async () => {
    const inputUrl = 'https://xhslink.com/o/one-time';
    const canonicalUrl = 'https://www.xiaohongshu.com/user/profile/user-1?xsec_token=token-123';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      return String(input) === inputUrl
        ? new Response('forbidden', { status: 403 })
        : new Response(pageHtml(profileState()));
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(new RednotePlatform().resolve({
      inputUrl,
      canonicalUrl,
      roomId: 'user-1',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    })).rejects.toMatchObject({ code: 'RISK_CONTROL' });
  });
});
