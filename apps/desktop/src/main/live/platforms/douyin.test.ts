import { describe, expect, it } from 'vitest';
import { DouyinPlatform, parseDouyinRoomHtml } from './douyin';
import { LivePlatformRegistry } from './registry';

function roomHtml(room: Record<string, unknown>, escaped = false): string {
  const payload = JSON.stringify({
    roomInfo: {
      room,
      anchor: { nickname: '测试主播' },
    },
  });
  return escaped
    ? `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`
    : `<script>window.__ROOM__ = ${payload}</script>`;
}

describe('DouyinPlatform URL matching', () => {
  const platform = new DouyinPlatform();

  it('normalizes stable live room URLs', () => {
    const match = platform.match(new URL('https://live.douyin.com/123456?from=share'));
    expect(match?.roomId).toBe('123456');
    expect(match?.canonicalUrl).toBe('https://live.douyin.com/123456');
  });

  it('accepts short links and www live paths but rejects other sites', () => {
    expect(platform.match(new URL('https://v.douyin.com/abc123/'))).toEqual({});
    expect(platform.match(new URL('https://www.douyin.com/live/987654'))?.roomId).toBe('987654');
    expect(platform.match(new URL('https://example.com/live/123'))).toBeUndefined();
  });

  it('extracts a URL from the full share text', () => {
    const registry = new LivePlatformRegistry();
    registry.register(platform);
    const result = registry.match('4- #在抖音，记录美好生活#【渡春】正在直播 https://v.douyin.com/5bdbyb6LckI/ 5@9.com :8pm.');
    expect(result.adapter.id).toBe('douyin');
    expect(result.match.canonicalUrl).toBeUndefined();
  });

  it('is discoverable through the registry', () => {
    const registry = new LivePlatformRegistry();
    registry.register(platform);
    expect(registry.match('https://live.douyin.com/123').adapter.id).toBe('douyin');
    expect(() => registry.match('https://example.com/live/123')).toThrow(/暂不支持/);
  });
});

describe('parseDouyinRoomHtml', () => {
  it('parses an ended room from escaped page data', () => {
    const snapshot = parseDouyinRoomHtml(roomHtml({
      id_str: '7376083140344859455',
      status: 4,
      title: '晚间电影',
      stream_url: null,
    }, true));

    expect(snapshot.isLive).toBe(false);
    expect(snapshot.offlineReason).toBe('ended');
    expect(snapshot.roomId).toBe('7376083140344859455');
    expect(snapshot.anchorName).toBe('测试主播');
    expect(snapshot.streams).toEqual([]);
  });

  it('parses FLV/HLS pull maps and nested SDK stream data', () => {
    const streamData = JSON.stringify({
      data: {
        origin: {
          main: {
            flv: 'https://pull.example.com/origin.flv?sign=secret',
            hls: 'https://pull.example.com/origin.m3u8?sign=secret',
            sdk_params: JSON.stringify({ vbitrate: 4000 }),
          },
        },
      },
    });
    const snapshot = parseDouyinRoomHtml(roomHtml({
      id_str: 'room-live',
      status: 2,
      title: '正在直播',
      stream_url: {
        flv_pull_url: {
          FULL_HD1: 'https://pull.example.com/hd?sign=secret',
        },
        hls_pull_url_map: {
          FULL_HD1: 'https://pull.example.com/hd.m3u8?sign=secret',
        },
        live_core_sdk_data: {
          pull_data: { stream_data: streamData },
        },
      },
    }));

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.streams.some((stream) => stream.url.includes('/origin.flv'))).toBe(true);
    expect(snapshot.streams.some((stream) => stream.url.includes('/origin.m3u8'))).toBe(true);
    expect(snapshot.streams.some((stream) => stream.url.includes('/hd?sign=secret'))).toBe(true);
    expect(snapshot.streams[0]?.protocol).toBe('flv');
  });

  it('classifies replay pages as offline even if the status looks live', () => {
    const snapshot = parseDouyinRoomHtml(roomHtml({
      id_str: 'replay-room',
      status: 2,
      title: '直播回放：精彩片段',
      stream_url: null,
    }));
    expect(snapshot.isLive).toBe(false);
    expect(snapshot.offlineReason).toBe('replay');
  });

  it('parses the reflow share page room and camelCase stream structure', () => {
    const payload = JSON.stringify({
      data: {
        room: {
          idStr: '7722328625567025939',
          status: 2,
          title: '渡春的直播间',
          streamUrl: {
            flvPullUrl: { HD1: 'https://pull.example.com/reflow.flv?sign=secret' },
            hlsPullUrlMap: { HD1: 'https://pull.example.com/reflow.m3u8?sign=secret' },
          },
          owner: { nickname: '渡春' },
        },
      },
    });
    const html = `<script>self.__rsc_f.push([1,${JSON.stringify(`5:["$","$L7",null,${payload}]`)}])</script>`;
    const snapshot = parseDouyinRoomHtml(html);

    expect(snapshot.isLive).toBe(true);
    expect(snapshot.roomId).toBe('7722328625567025939');
    expect(snapshot.anchorName).toBe('渡春');
    expect(snapshot.streams.some((stream) => stream.protocol === 'flv')).toBe(true);
    expect(snapshot.streams.some((stream) => stream.protocol === 'hls')).toBe(true);
  });

  it('distinguishes risk control from a page structure change', () => {
    expect(() => parseDouyinRoomHtml('<html>安全验证 验证码</html>')).toThrow(/安全验证/);
    expect(() => parseDouyinRoomHtml('<html>unexpected page</html>')).toThrow(/页面结构/);
  });
});
