import type { LiveQuality, LiveSnapshot, LiveStreamCandidate } from '@downloader/shared';
import { DESKTOP_LIVE_USER_AGENT, fetchLivePage } from './fetch-live-page';
import { normalizeMediaUrl, type PageRecord } from './page-data';
import {
  LivePlatformError,
  type LivePlatformAdapter,
  type LiveResolveContext,
  type LiveResolveRequest,
  type LiveUrlMatch,
} from './types';

const API_ORIGIN = 'https://api.live.bilibili.com';
const REFERER = 'https://live.bilibili.com/';

function asRecord(value: unknown): PageRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as PageRecord
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function qualityForQn(qn: number): LiveQuality {
  if (qn >= 10000) return 'source';
  if (qn >= 400) return '1080p';
  if (qn >= 250) return '720p';
  return 'worst';
}

function bitrateFromExtra(extra: string): number | undefined {
  const match = /(?:^|&)origin_bitrate=(\d+)/i.exec(extra);
  const kbps = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(kbps) && kbps > 0 ? kbps * 1000 : undefined;
}

function buildStreamCandidates(playurl: PageRecord): LiveStreamCandidate[] {
  const candidates = new Map<string, LiveStreamCandidate>();

  for (const protocolEntry of asArray(playurl.stream)) {
    const protocolRecord = asRecord(protocolEntry);
    if (!protocolRecord) continue;
    const protocolName = text(protocolRecord.protocol_name)?.toLowerCase();

    for (const formatEntry of asArray(protocolRecord.format)) {
      const formatRecord = asRecord(formatEntry);
      if (!formatRecord) continue;
      const formatName = text(formatRecord.format_name)?.toLowerCase();

      for (const codecEntry of asArray(formatRecord.codec)) {
        const codecRecord = asRecord(codecEntry);
        if (!codecRecord) continue;
        const codecName = text(codecRecord.codec_name)?.toLowerCase();
        const currentQn = Number(codecRecord.current_qn);
        const quality = qualityForQn(Number.isFinite(currentQn) ? currentQn : 0);
        const videoCodec: LiveStreamCandidate['videoCodec'] = codecName?.includes('hevc')
          || codecName?.includes('265')
          ? 'h265'
          : codecName?.includes('avc') || codecName?.includes('264')
            ? 'h264'
            : 'unknown';

        for (const urlInfoEntry of asArray(codecRecord.url_info)) {
          const urlInfo = asRecord(urlInfoEntry);
          const host = text(urlInfo?.host);
          const baseUrl = text(codecRecord.base_url);
          if (!urlInfo || !host || !baseUrl) continue;

          const extra = text(urlInfo.extra) || '';
          const separator = baseUrl.includes('?')
            ? (baseUrl.endsWith('?') || extra.startsWith('&') ? '' : '&')
            : '?';
          const rawUrl = `${host.replace(/\/+$/, '')}${baseUrl}${separator}${extra.replace(/^[?&]+/, '')}`;
          const url = normalizeMediaUrl(rawUrl);
          if (!url || candidates.has(url)) continue;

          let protocol: LiveStreamCandidate['protocol'];
          const pathname = new URL(url).pathname.toLowerCase();
          if (pathname.endsWith('.flv')) {
            protocol = 'flv';
          } else if (pathname.endsWith('.m3u8')) {
            protocol = 'hls';
          } else if (protocolName === 'http_hls' || formatName === 'ts' || formatName === 'fmp4') {
            protocol = 'hls';
          } else {
            protocol = 'flv';
          }

          candidates.set(url, {
            protocol,
            url,
            quality,
            bitrate: bitrateFromExtra(extra),
            videoCodec,
          });
        }
      }
    }
  }

  const qualityRank: Record<LiveQuality, number> = {
    source: 4,
    '1080p': 3,
    '720p': 2,
    worst: 1,
  };

  return [...candidates.values()].sort((left, right) => {
    if (left.protocol !== right.protocol) return left.protocol === 'flv' ? -1 : 1;
    const leftH264 = left.videoCodec === 'h264' ? 0 : 1;
    const rightH264 = right.videoCodec === 'h264' ? 0 : 1;
    if (leftH264 !== rightH264) return leftH264 - rightH264;
    if (left.quality !== right.quality) return qualityRank[right.quality] - qualityRank[left.quality];
    return (right.bitrate || 0) - (left.bitrate || 0);
  });
}

export function bilibiliRoomIdFromUrl(value: string | URL): string | undefined {
  let url: URL;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    return undefined;
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'live.bilibili.com' && !host.endsWith('.live.bilibili.com')) return undefined;

  const parts = url.pathname.split('/').filter(Boolean);
  const pathRoomId = /^\d+$/.test(parts[0] || '') ? parts[0] : undefined;
  const queryRoomId = url.searchParams.get('room_id') || url.searchParams.get('roomId') || undefined;
  return pathRoomId || (queryRoomId && /^\d+$/.test(queryRoomId) ? queryRoomId : undefined);
}

export function parseBilibiliPlayInfo(
  payload: unknown,
  fallbackRoomId?: string,
  metadata: { anchorName?: string; roomTitle?: string } = {},
): LiveSnapshot {
  const envelope = asRecord(payload);
  if (!envelope || envelope.code !== 0) {
    const code = envelope?.code;
    const message = text(envelope?.message) || text(envelope?.msg) || '直播流接口返回异常';
    if (code === -352 || code === -412 || /风控|安全验证|访问过于频繁|请求过快/i.test(message)) {
      throw new LivePlatformError('RISK_CONTROL', `哔哩哔哩触发访问限制：${message}；请导入 Cookie、配置代理或稍后重试`);
    }
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', `哔哩哔哩直播流接口返回异常：${message}${code !== undefined ? `（${String(code)}）` : ''}`);
  }

  const data = asRecord(envelope.data);
  if (!data) throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '哔哩哔哩直播流接口缺少 data 字段');

  const roomId = text(data.room_id) || fallbackRoomId;
  const canonicalUrl = roomId ? `https://live.bilibili.com/${encodeURIComponent(roomId)}` : undefined;
  const baseSnapshot = {
    roomId,
    canonicalUrl,
    anchorName: metadata.anchorName,
    roomTitle: metadata.roomTitle,
    resolvedAt: new Date().toISOString(),
  };

  if (Number(data.live_status) !== 1) {
    return {
      ...baseSnapshot,
      isLive: false,
      offlineReason: 'unknown',
      streams: [],
    };
  }

  const playurlInfo = asRecord(data.playurl_info);
  const playurl = asRecord(playurlInfo?.playurl);
  if (!playurl) {
    throw new LivePlatformError('STREAM_UNAVAILABLE', '哔哩哔哩显示直播中，但没有返回播放信息；可能需要登录 Cookie 或房间为加密/专属场次');
  }

  const streams = buildStreamCandidates(playurl);
  if (streams.length === 0) {
    throw new LivePlatformError('STREAM_UNAVAILABLE', '哔哩哔哩显示直播中，但没有解析到可用 FLV/HLS 播放地址');
  }

  return {
    ...baseSnapshot,
    isLive: true,
    streams,
  };
}

async function fetchBilibiliJson(
  request: LiveResolveRequest,
  context: LiveResolveContext,
  pathOrUrl: string,
): Promise<PageRecord> {
  const target = pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')
    ? pathOrUrl
    : `${API_ORIGIN}${pathOrUrl}`;
  const page = await fetchLivePage(request, context, {
    platformName: '哔哩哔哩',
    userAgent: DESKTOP_LIVE_USER_AGENT,
    referer: REFERER,
    extraHeaders: {
      accept: 'application/json, text/plain, */*',
    },
  }, target);

  try {
    const parsed = JSON.parse(page.html) as unknown;
    const record = asRecord(parsed);
    if (!record) throw new Error('response is not a JSON object');
    return record;
  } catch (error) {
    if (error instanceof LivePlatformError) throw error;
    if (/安全验证|验证码|访问过于频繁|请求过快|操作过于频繁|risk_control|captcha/i.test(page.html)) {
      throw new LivePlatformError('RISK_CONTROL', '哔哩哔哩返回安全验证或访问限制页面，请导入 Cookie、配置代理或稍后重试');
    }
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '哔哩哔哩接口返回了无法解析的内容，页面或接口结构可能已变化');
  }
}

function assertBilibiliSuccess(envelope: PageRecord, fallbackMessage: string): void {
  if (envelope.code === 0) return;
  const code = envelope.code;
  const message = text(envelope.message) || text(envelope.msg) || fallbackMessage;

  if (code === 60003 || code === 60004) {
    throw new LivePlatformError('ROOM_NOT_FOUND', `哔哩哔哩直播间不存在或已下线：${message}`, false);
  }
  if (code === -101) {
    throw new LivePlatformError('AUTH_REQUIRED', '哔哩哔哩要求登录后才能读取该直播间或清晰度，请在“视频下载器 → 登录态”导入有效 Cookie');
  }
  if (code === -352 || code === -412 || /风控|安全验证|访问过于频繁|请求过快/i.test(message)) {
    throw new LivePlatformError('RISK_CONTROL', `哔哩哔哩触发访问限制：${message}；请导入 Cookie、配置代理或稍后重试`);
  }
  throw new LivePlatformError('PLATFORM_PARSE_CHANGED', `哔哩哔哩接口返回异常：${message}（${String(code)}）`);
}

export class BilibiliPlatform implements LivePlatformAdapter {
  readonly id = 'bilibili';
  readonly displayName = '哔哩哔哩直播';
  readonly capabilities = {
    stableRoomMonitoring: true,
    shortLinkSupported: true,
    cookieMode: 'optional' as const,
    qualityLevels: ['source', '1080p', '720p', 'worst'] as const,
    experimental: false,
    notes: '优先使用 https://live.bilibili.com/房间号；也支持 b23.tv 短链。游客可录制公开流，登录专属或更高清晰度可能需要导入 B 站 Cookie。',
  };

  match(inputUrl: URL): LiveUrlMatch | undefined {
    const host = inputUrl.hostname.toLowerCase();
    const roomId = bilibiliRoomIdFromUrl(inputUrl);
    if (roomId) {
      return {
        roomId,
        canonicalUrl: `https://live.bilibili.com/${encodeURIComponent(roomId)}`,
      };
    }
    if (host === 'b23.tv' || host.endsWith('.b23.tv')) return {};
    return undefined;
  }

  async resolve(request: LiveResolveRequest, context: LiveResolveContext): Promise<LiveSnapshot> {
    let roomId = request.roomId || bilibiliRoomIdFromUrl(request.canonicalUrl || request.inputUrl);

    if (!roomId) {
      const shortLinkPage = await fetchLivePage(request, context, {
        platformName: '哔哩哔哩',
        userAgent: DESKTOP_LIVE_USER_AGENT,
        referer: REFERER,
      }, request.canonicalUrl || request.inputUrl);
      roomId = bilibiliRoomIdFromUrl(shortLinkPage.finalUrl);
      if (!roomId) {
        throw new LivePlatformError(
          'UNSUPPORTED_URL',
          '这个链接没有跳转到可识别的哔哩哔哩直播间，请复制 https://live.bilibili.com/房间号 形式的链接',
          false,
        );
      }
    }

    const initEnvelope = await fetchBilibiliJson(
      request,
      context,
      `/room/v1/Room/room_init?id=${encodeURIComponent(roomId)}`,
    );
    assertBilibiliSuccess(initEnvelope, '无法初始化哔哩哔哩直播间');
    const init = asRecord(initEnvelope.data);
    const canonicalRoomId = text(init?.room_id) || roomId;
    const uid = text(init?.uid);
    const canonicalUrl = `https://live.bilibili.com/${encodeURIComponent(canonicalRoomId)}`;

    if (init?.encrypted === true) {
      throw new LivePlatformError('AUTH_REQUIRED', '哔哩哔哩加密/密码直播间暂不支持，请使用公开直播间或导入有权访问的 Cookie');
    }

    const roomInfoPromise = fetchBilibiliJson(
      request,
      context,
      `/room/v1/Room/get_info?room_id=${encodeURIComponent(canonicalRoomId)}`,
    ).then((envelope) => (envelope.code === 0 ? asRecord(envelope.data) : undefined))
      .catch(() => undefined);

    const masterInfoPromise = uid
      ? fetchBilibiliJson(
        request,
        context,
        `/live_user/v1/Master/info?uid=${encodeURIComponent(uid)}`,
      ).then((envelope) => (envelope.code === 0 ? asRecord(envelope.data) : undefined))
        .catch(() => undefined)
      : Promise.resolve(undefined);

    const [roomInfo, masterEnvelope] = await Promise.all([roomInfoPromise, masterInfoPromise]);
    const masterInfo = asRecord(masterEnvelope?.info);
    const anchorName = text(masterInfo?.uname) || text(roomInfo?.uname);
    const roomTitle = text(roomInfo?.title);

    if (Number(init?.live_status) !== 1) {
      return {
        isLive: false,
        canonicalUrl,
        roomId: canonicalRoomId,
        anchorName,
        roomTitle,
        offlineReason: 'unknown',
        streams: [],
        resolvedAt: new Date().toISOString(),
      };
    }

    const playEnvelope = await fetchBilibiliJson(
      request,
      context,
      `/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${encodeURIComponent(canonicalRoomId)}`
        + '&qn=10000&protocol=0,1&format=0,1,2&codec=0,1&only_audio=0',
    );

    const snapshot = parseBilibiliPlayInfo(playEnvelope, canonicalRoomId, { anchorName, roomTitle });
    snapshot.roomId = canonicalRoomId;
    snapshot.canonicalUrl = canonicalUrl;
    return snapshot;
  }

  getRecordingHeaders(): Record<string, string> {
    return {
      referer: REFERER,
      'user-agent': DESKTOP_LIVE_USER_AGENT,
    };
  }
}
