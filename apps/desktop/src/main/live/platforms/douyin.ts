import type { LiveSnapshot, LiveStreamCandidate } from '@downloader/shared';
import { LivePlatformError, type LivePlatformAdapter, type LiveResolveContext, type LiveResolveRequest, type LiveUrlMatch } from './types';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

interface ParsedRoom {
  room: Record<string, any>;
  anchor?: Record<string, any>;
}

function precedingBackslashes(text: string, index: number): number {
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) count += 1;
  return count;
}

function isJsonQuote(text: string, index: number, escapedPayload: boolean): boolean {
  if (text[index] !== '"') return false;
  const slashes = precedingBackslashes(text, index);
  return escapedPayload
    ? slashes % 4 === 0 || slashes % 4 === 1
    : slashes % 2 === 0;
}

function extractObjectAt(text: string, openIndex: number, escapedPayload: boolean): string | undefined {
  let depth = 0;
  let inString = false;

  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' && isJsonQuote(text, index, escapedPayload)) {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, index + 1);
    }
  }
  return undefined;
}

function parseObjectSource(source: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(source);
    return value && typeof value === 'object' ? value as Record<string, any> : undefined;
  } catch {
    try {
      if (!source.includes('\\"')) return undefined;
      const jsonText = JSON.parse(`"${source}"`) as string;
      const value = JSON.parse(jsonText);
      return value && typeof value === 'object' ? value as Record<string, any> : undefined;
    } catch {
      return undefined;
    }
  }
}

function findRoomInfo(html: string): ParsedRoom | undefined {
  for (const key of ['roomInfo', 'room'] as const) {
    const pattern = new RegExp(`\\\\?"${key}\\\\?"\\s*:`, 'g');
    for (const match of html.matchAll(pattern)) {
      const escapedPayload = match[0].includes('\\"');
      const colonIndex = match.index! + match[0].length;
      const openIndex = html.indexOf('{', colonIndex);
      if (openIndex < 0 || openIndex - colonIndex > 20) continue;
      const source = extractObjectAt(html, openIndex, escapedPayload);
      if (!source) continue;
      const info = parseObjectSource(source);
      if (!info) continue;
      const room = info.room && typeof info.room === 'object'
        ? info.room as Record<string, any>
        : key === 'room' ? info : undefined;
      if (!room || typeof room !== 'object') continue;
      if (room.status === undefined && room.status_str === undefined && !room.stream_url && !room.streamUrl) {
        continue;
      }
      const anchor = info.anchor || info.owner || room.owner;
      return {
        room,
        anchor: anchor && typeof anchor === 'object' ? anchor : undefined,
      };
    }
  }
  return undefined;
}

function normalizeStreamUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const raw = value.trim().replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function bitrateFrom(value: Record<string, any>): number | undefined {
  const direct = Number(value.vbitrate ?? value.bitrate);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (typeof value.sdk_params === 'string') {
    try {
      const params = JSON.parse(value.sdk_params) as Record<string, unknown>;
      const parsed = Number(params.vbitrate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } catch {
      // Ignore malformed optional stream metadata.
    }
  }
  return undefined;
}

function collectStreams(room: Record<string, any>): LiveStreamCandidate[] {
  const candidates = new Map<string, LiveStreamCandidate>();
  const visited = new WeakSet<object>();

  function add(urlValue: unknown, protocol: 'flv' | 'hls', bitrate?: number): void {
    const url = normalizeStreamUrl(urlValue);
    if (!url || candidates.has(url)) return;
    candidates.set(url, { protocol, url, quality: 'source', bitrate });
  }

  function walk(value: unknown, depth: number): void {
    if (!value || depth > 10) return;
    if (typeof value === 'string') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);

    const record = value as Record<string, any>;
    const bitrate = bitrateFrom(record);
    add(record.flv, 'flv', bitrate);
    add(record.hls, 'hls', bitrate);
    add(record.flv_url, 'flv', bitrate);
    add(record.hls_url, 'hls', bitrate);

    for (const key of ['flv_pull_url', 'flvPullUrl'] as const) {
      const streams = record[key];
      if (streams && typeof streams === 'object' && !Array.isArray(streams)) {
        for (const url of Object.values(streams)) add(url, 'flv', bitrate);
      }
    }
    for (const key of ['hls_pull_url_map', 'hlsPullUrlMap'] as const) {
      const streams = record[key];
      if (streams && typeof streams === 'object' && !Array.isArray(streams)) {
        for (const url of Object.values(streams)) add(url, 'hls', bitrate);
      }
    }

    for (const key of ['stream_data', 'streamData'] as const) {
      const streamData = record[key];
      if (typeof streamData === 'string' && streamData.trim().startsWith('{')) {
        try {
          walk(JSON.parse(streamData), depth + 1);
        } catch {
          // The page can contain incomplete optional SDK payloads.
        }
      }
    }

    for (const [key, child] of Object.entries(record)) {
      if ([
        'sdk_params',
        'stream_data',
        'streamData',
        'flv_pull_url',
        'flvPullUrl',
        'hls_pull_url_map',
        'hlsPullUrlMap',
      ].includes(key)) continue;
      walk(child, depth + 1);
    }
  }

  walk(room.stream_url ?? room.streamUrl, 0);
  return [...candidates.values()].sort((left, right) => {
    if (left.protocol !== right.protocol) return left.protocol === 'flv' ? -1 : 1;
    return (right.bitrate || 0) - (left.bitrate || 0);
  });
}

export function parseDouyinRoomHtml(html: string): LiveSnapshot {
  const parsed = findRoomInfo(html);
  if (!parsed) {
    if (/安全验证|验证码|访问过于频繁|risk_control|verify/i.test(html)) {
      throw new LivePlatformError('RISK_CONTROL', '抖音要求安全验证或触发访问限制，请导入有效 Cookie、配置代理或稍后重试');
    }
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '无法解析抖音直播间数据，页面结构可能已变化或当前地址不是直播间');
  }

  const { room, anchor } = parsed;
  const status = Number(room.status ?? room.status_str);
  const streams = collectStreams(room);
  const title = typeof room.title === 'string' ? room.title : undefined;
  const anchorName = typeof anchor?.nickname === 'string' ? anchor.nickname : undefined;
  const roomId = String(room.id_str ?? room.idStr ?? room.id ?? room.roomId ?? '');

  if (status === 4 || /回放/.test(title || '')) {
    return {
      isLive: false,
      roomId: roomId || undefined,
      anchorName,
      roomTitle: title,
      offlineReason: /回放/.test(title || '') ? 'replay' : 'ended',
      streams: [],
      resolvedAt: new Date().toISOString(),
    };
  }

  if (status === 2 || streams.length > 0) {
    if (streams.length === 0) {
      throw new LivePlatformError('STREAM_UNAVAILABLE', '抖音显示直播中，但没有解析到可用播放地址；可能需要登录或页面结构已变化');
    }
    return {
      isLive: true,
      roomId: roomId || undefined,
      anchorName,
      roomTitle: title,
      streams,
      resolvedAt: new Date().toISOString(),
    };
  }

  return {
    isLive: false,
    roomId: roomId || undefined,
    anchorName,
    roomTitle: title,
    offlineReason: status === 4 ? 'ended' : 'unknown',
    streams: [],
    resolvedAt: new Date().toISOString(),
  };
}

export class DouyinPlatform implements LivePlatformAdapter {
  readonly id = 'douyin';
  readonly displayName = '抖音直播';
  readonly capabilities = {
    stableRoomMonitoring: true,
    shortLinkSupported: true,
    cookieMode: 'optional' as const,
    qualityLevels: ['source'] as const,
    experimental: true,
    notes: '首版实验性适配公开直播间；优先使用 https://live.douyin.com/直播间号，遇到风控时可导入 Cookie。',
  };

  match(inputUrl: URL): LiveUrlMatch | undefined {
    const host = inputUrl.hostname.toLowerCase();
    if (host === 'live.douyin.com') {
      const roomId = inputUrl.pathname.split('/').filter(Boolean)[0];
      if (!roomId || ['webcast', 'favicon.ico'].includes(roomId)) return undefined;
      return {
        roomId,
        canonicalUrl: `https://live.douyin.com/${encodeURIComponent(roomId)}`,
      };
    }
    if (host === 'v.douyin.com') return {};
    if (host === 'www.douyin.com' && inputUrl.pathname.startsWith('/live/')) {
      const roomId = inputUrl.pathname.split('/').filter(Boolean)[1];
      return roomId ? { roomId, canonicalUrl: inputUrl.toString() } : undefined;
    }
    return undefined;
  }

  async resolve(request: LiveResolveRequest, context: LiveResolveContext): Promise<LiveSnapshot> {
    const target = request.canonicalUrl || request.inputUrl;
    let cookie: string | undefined;
    try {
      cookie = await context.getCookieHeader(target);
    } catch {
      // Cookie decryption failure should surface only when the platform requires it.
    }

    const timeout = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([context.signal, timeout]);
    let response: Response;
    try {
      response = await fetch(target, {
        method: 'GET',
        redirect: 'follow',
        signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://live.douyin.com/',
          ...(cookie ? { cookie } : {}),
        },
      });
    } catch (error) {
      if (context.signal.aborted) throw error;
      const timedOut = error instanceof Error && /timeout|aborted/i.test(error.name + error.message);
      throw new LivePlatformError(
        timedOut ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
        timedOut ? '访问抖音直播间超时，请检查网络或代理后重试' : '无法连接抖音，请检查网络或代理后重试',
      );
    }

    if (response.status === 403 || response.status === 429) {
      throw new LivePlatformError('RISK_CONTROL', `抖音拒绝了访问（HTTP ${response.status}），请导入 Cookie、配置代理或稍后重试`);
    }
    if (response.status === 404 || response.status === 410) {
      throw new LivePlatformError('ROOM_NOT_FOUND', '抖音直播间不存在或已被删除', false);
    }
    if (!response.ok) {
      throw new LivePlatformError('NETWORK_ERROR', `抖音页面返回 HTTP ${response.status}`);
    }

    const html = await response.text();
    return parseDouyinRoomHtml(html);
  }

  getRecordingHeaders(): Record<string, string> {
    return {
      referer: 'https://live.douyin.com/',
      'user-agent': USER_AGENT,
    };
  }
}
