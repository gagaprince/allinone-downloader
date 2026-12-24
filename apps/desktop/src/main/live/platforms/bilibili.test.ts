import { afterEach, describe, expect, it, vi } from 'vitest';
import { BilibiliPlatform, parseBilibiliPlayInfo } from './bilibili';
import { LivePlatformRegistry } from './registry';

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, finalUrl?: string): Response {
  const response = new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  if (finalUrl) Object.defineProperty(response, 'url', { value: finalUrl });
  return response;
}

function playEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    message: 'OK',
    data: {
      room_id: 22490788,
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 10000, desc: '原画' },
            { qn: 250, desc: '超清' },
          ],
          stream: [
            {
              protocol_name: 'http_stream',
              format: [
                {
                  format_name: 'flv',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 250,
                      accept_qn: [10000, 250],
                      base_url: '/live/example/live_2500.flv?',
                      url_info: [
                        {
                          host: 'https://flv-cdn.example.com',
                          extra: 'expires=1798000000&origin_bitrate=1281&sign=abc',
                        },
                      ],
                    },
                    {
                      codec_name: 'hevc',
                      current_qn: 400,
                      accept_qn: [10000, 400],
                      base_url: '/live/example/live_hevc.flv?',
                      url_info: [
                        {
                          host: 'https://flv-cdn.example.com',
                          extra: 'expires=1798000000&origin_bitrate=1600&sign=def',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              protocol_name: 'http_hls',
              format: [
                {
                  format_name: 'ts',
                  codec: [
                    {
                      codec_name: 'avc',
                      current_qn: 250,
                      accept_qn: [10000, 250],
                      base_url: '/live/example/live_2500.m3u8?',
                      url_info: [
                        {
                          host: 'https://hls-cdn.example.com',
                          extra: 'expires=1798000000&sign=ghi',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      ...overrides,
    },
  };
}

describe('BilibiliPlatform URL matching', () => {
  const platform = new BilibiliPlatform();

  it('normalizes numeric live room URLs', () => {
    const match = platform.match(new URL('https://live.bilibili.com/22490788?spm_id_from=test'));
    expect(match?.roomId).toBe('22490788');
    expect(match?.canonicalUrl).toBe('https://live.bilibili.com/22490788');
  });

  it('accepts short IDs and b23 short links but rejects unrelated sites', () => {
    expect(platform.match(new URL('https://live.bilibili.com/1'))?.roomId).toBe('1');
    expect(platform.match(new URL('https://b23.tv/exampleLive'))).toEqual({});
    expect(platform.match(new URL('https://www.bilibili.com/video/BV1example'))).toBeUndefined();
  });

  it('extracts URLs from share text through the registry', () => {
    const registry = new LivePlatformRegistry();
    registry.register(platform);
    const result = registry.match('哔哩哔哩直播 https://live.bilibili.com/22490788?share_source=copy 快来');
    expect(result.adapter.id).toBe('bilibili');
    expect(result.match.roomId).toBe('22490788');
  });
});

describe('parseBilibiliPlayInfo', () => {
  it('parses FLV/HLS candidates and prefers compatible H.264 FLV first', () => {
    const snapshot = parseBilibiliPlayInfo(playEnvelope(), '22490788', {
      anchorName: '测试主播',
      roomTitle: '深夜直播',
    });

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.roomId).toBe('22490788');
    expect(snapshot.anchorName).toBe('测试主播');
    expect(snapshot.roomTitle).toBe('深夜直播');
    expect(snapshot.streams[0]).toMatchObject({
      protocol: 'flv',
      videoCodec: 'h264',
      quality: '720p',
      bitrate: 1_281_000,
      url: 'https://flv-cdn.example.com/live/example/live_2500.flv?expires=1798000000&origin_bitrate=1281&sign=abc',
    });
    expect(snapshot.streams.some((stream) => stream.protocol === 'hls')).toBe(true);
    expect(snapshot.streams.some((stream) => stream.videoCodec === 'h265')).toBe(true);
  });

  it('returns offline for non-live statuses', () => {
    const snapshot = parseBilibiliPlayInfo({
      code: 0,
      data: { room_id: 1, live_status: 0, playurl_info: null },
    });

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.offlineReason).toBe('unknown');
    expect(snapshot.streams).toEqual([]);
  });

  it('throws when a live room has no playable stream', () => {
    expect(() => parseBilibiliPlayInfo({
      code: 0,
      data: { room_id: 1, live_status: 1, playurl_info: { playurl: { stream: [] } } },
    })).toThrow(/没有解析到可用/);
  });

  it('classifies risk-control responses distinctly', () => {
    expect(() => parseBilibiliPlayInfo({
      code: -352,
      message: '-352',
    })).toThrow(/访问限制/);
  });
});

describe('BilibiliPlatform.resolve', () => {
  it('resolves short room ids through room init and loads metadata/streams', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/room/v1/Room/room_init')) {
        return jsonResponse({
          code: 0,
          data: { room_id: 5440, uid: 9617619, live_status: 1, encrypted: false },
        });
      }
      if (url.includes('/room/v1/Room/get_info')) {
        return jsonResponse({ code: 0, data: { title: '测试房间标题' } });
      }
      if (url.includes('/live_user/v1/Master/info')) {
        return jsonResponse({ code: 0, data: { info: { uname: '测试主播' } } });
      }
      if (url.includes('/getRoomPlayInfo')) return jsonResponse(playEnvelope());
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new BilibiliPlatform().resolve({
      inputUrl: 'https://live.bilibili.com/1',
      canonicalUrl: 'https://live.bilibili.com/1',
      roomId: '1',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.roomId).toBe('5440');
    expect(snapshot.canonicalUrl).toBe('https://live.bilibili.com/5440');
    expect(snapshot.anchorName).toBe('测试主播');
    expect(snapshot.roomTitle).toBe('测试房间标题');
    expect(snapshot.isLive).toBe(true);
    expect(snapshot.streams.length).toBeGreaterThan(0);

    const requestedUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(requestedUrls[0]).toContain('room_init?id=1');
    expect(requestedUrls).toEqual(expect.arrayContaining([
      expect.stringContaining('get_info?room_id=5440'),
      expect.stringContaining('Master/info?uid=9617619'),
      expect.stringContaining('getRoomPlayInfo?room_id=5440'),
    ]));
  });

  it('follows b23 short links before calling the API', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://b23.tv/live-demo') {
        return jsonResponse('<html></html>', 'https://live.bilibili.com/22490788?share_source=copy');
      }
      if (url.includes('/room/v1/Room/room_init')) {
        return jsonResponse({
          code: 0,
          data: { room_id: 22490788, uid: 25237642, live_status: 0, encrypted: false },
        });
      }
      if (url.includes('/room/v1/Room/get_info')) {
        return jsonResponse({ code: 0, data: { title: '离线房间' } });
      }
      if (url.includes('/live_user/v1/Master/info')) {
        return jsonResponse({ code: 0, data: { info: { uname: '离线主播' } } });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const snapshot = await new BilibiliPlatform().resolve({
      inputUrl: 'https://b23.tv/live-demo',
      quality: 'source',
    }, {
      signal: new AbortController().signal,
      getCookieHeader: async () => undefined,
    });

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.roomId).toBe('22490788');
    expect(snapshot.anchorName).toBe('离线主播');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://b23.tv/live-demo');
  });
});
