import type { LiveSnapshot, LiveStreamCandidate } from '@downloader/shared';
import {
  DESKTOP_LIVE_USER_AGENT,
  fetchLivePage,
} from './fetch-live-page';
import {
  looksLikeRiskControl,
  extractBalancedObject,
  normalizeMediaUrl,
  parseInitialState,
  parsePageObject,
  type PageRecord,
} from './page-data';
import {
  LivePlatformError,
  type LivePlatformAdapter,
  type LiveResolveContext,
  type LiveResolveRequest,
  type LiveUrlMatch,
} from './types';

function asRecord(value: unknown): PageRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as PageRecord
    : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

const KUAISHOU_MOBILE_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function parseKuaishouInitState(html: string): PageRecord | undefined {
  const marker = /window\.INIT_STATE\s*=\s*/.exec(html);
  if (!marker || marker.index === undefined) return undefined;
  const source = extractBalancedObject(html, marker.index + marker[0].length);
  return source ? parsePageObject(source) : undefined;
}

function findKuaishouH5LiveData(value: unknown, depth = 0): PageRecord | undefined {
  if (depth > 10 || !value || typeof value !== 'object') return undefined;
  const record = asRecord(value);
  if (record) {
    const liveStream = asRecord(record.liveStream);
    if (liveStream && (
      liveStream.playUrls
      || liveStream.hlsPlayUrl
      || liveStream.living !== undefined
      || liveStream.user
    )) {
      return record;
    }
  }
  for (const child of Object.values(record || value as Record<string, unknown>)) {
    const found = findKuaishouH5LiveData(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function parseKuaishouH5ShareState(html: string): PageRecord | undefined {
  const state = parseKuaishouInitState(html);
  if (!state) return undefined;
  const liveData = findKuaishouH5LiveData(state);
  const liveStream = asRecord(liveData?.liveStream);
  if (!liveData || !liveStream) return undefined;
  const author = asRecord(liveStream.user) || asRecord(liveData.author) || {};
  return {
    author,
    isLiving: liveStream.living ?? liveData.living,
    liveStream,
  };
}

function normalizeKuaishouShareTarget(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }

  if (url.hostname.toLowerCase() !== 'v.kuaishou.com') return value;
  const firstSegment = url.pathname.split('/').filter(Boolean)[0] || '';
  const shortCode = /^[A-Za-z0-9_-]+/.exec(firstSegment)?.[0];
  if (!shortCode) return value;

  const normalized = new URL(`https://v.kuaishou.com/${shortCode}`);
  normalized.search = url.search;
  return normalized.toString();
}

function isKuaishouShortShareUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === 'v.kuaishou.com'
      && /^\/[A-Za-z0-9_-]+/.test(url.pathname);
  } catch {
    return false;
  }
}

function streamProtocol(url: string): 'flv' | 'hls' {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m3u8') ? 'hls' : 'flv';
  } catch {
    return 'flv';
  }
}

function collectStreams(liveStream: PageRecord): LiveStreamCandidate[] {
  const candidates = new Map<string, LiveStreamCandidate>();
  const playUrls = liveStream.playUrls;
  if (!playUrls || typeof playUrls !== 'object') return [];

  function add(value: unknown, bitrate?: number, codec?: 'h264' | 'h265'): void {
    const url = normalizeMediaUrl(value);
    if (!url || candidates.has(url)) return;
    candidates.set(url, {
      protocol: streamProtocol(url),
      url,
      quality: 'source',
      bitrate,
      videoCodec: codec || 'unknown',
    });
  }

  function representation(value: unknown, codec?: 'h264' | 'h265'): void {
    const record = asRecord(value);
    if (!record) return;
    const parsedBitrate = Number(record.bitrate ?? record.bizBitrate ?? record.maxBitrate);
    const bitrate = Number.isFinite(parsedBitrate) && parsedBitrate > 0 ? parsedBitrate : undefined;
    const codecText = typeof record.codec === 'string' ? record.codec.toLowerCase() : '';
    const resolvedCodec = codec ?? (
      codecText.includes('hevc') || codecText.includes('265')
        ? 'h265'
        : codecText.includes('avc') || codecText.includes('264')
          ? 'h264'
          : undefined
    );
    add(record.url ?? record.playUrl ?? record.flvUrl, bitrate, resolvedCodec);
    for (const key of ['backupUrl', 'backupUrls', 'urlList']) {
      const urls = record[key];
      if (Array.isArray(urls)) {
        for (const url of urls) add(url, bitrate, resolvedCodec);
      } else if (typeof urls === 'string') {
        add(urls, bitrate, resolvedCodec);
      }
    }
  }

  function adaptationSet(value: unknown, codec?: 'h264' | 'h265'): void {
    if (Array.isArray(value)) {
      for (const item of value) adaptationSet(item, codec);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    const representations = record.representation ?? record.representations;
    if (Array.isArray(representations)) {
      for (const item of representations) representation(item, codec);
    } else {
      representation(representations, codec);
    }
  }

  function playUrlGroup(value: unknown, codec?: 'h264' | 'h265'): void {
    if (Array.isArray(value)) {
      for (const item of value) playUrlGroup(item, codec);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    if (record.adaptationSet) adaptationSet(record.adaptationSet, codec);
    if (record.representation || record.representations) {
      adaptationSet(record, codec);
    }
    if (record.url || record.playUrl || record.flvUrl) representation(record, codec);
  }

  if (Array.isArray(playUrls)) {
    for (const group of playUrls) playUrlGroup(group);
  } else {
    const groups = Object.entries(playUrls as Record<string, unknown>);
    groups.sort(([left], [right]) => {
      const leftH264 = left.toLowerCase() === 'h264' ? 0 : 1;
      const rightH264 = right.toLowerCase() === 'h264' ? 0 : 1;
      return leftH264 - rightH264;
    });
    for (const [key, group] of groups) {
      const normalizedKey = key.toLowerCase();
      const codec = normalizedKey.includes('265') || normalizedKey.includes('hevc')
        ? 'h265'
        : normalizedKey.includes('264') ? 'h264' : undefined;
      playUrlGroup(group, codec);
    }
  }

  return [...candidates.values()].sort((left, right) => {
    if (left.protocol !== right.protocol) return left.protocol === 'flv' ? -1 : 1;
    const leftCodec = left.videoCodec === 'h264' ? 0 : 1;
    const rightCodec = right.videoCodec === 'h264' ? 0 : 1;
    if (leftCodec !== rightCodec) return leftCodec - rightCodec;
    return (right.bitrate || 0) - (left.bitrate || 0);
  });
}

function kuaishouUserIdFromUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (host === 'live.kuaishou.com' && ['u', 'profile'].includes(parts[0] || '')) {
    return parts[1] || parsed.searchParams.get('principalId') || undefined;
  }
  if (host === 'v.m.chenzhongtech.com' || host === 'm.chenzhongtech.com') {
    if (parts[0] === 'fw' && parts[1] === 'live' && parts[2]) return parts[2];
  }
  if (host === 'www.kuaishou.com') {
    if (parts[0] === 'profile' && parts[1]) return parts[1];
    return parsed.searchParams.get('userId') || parsed.searchParams.get('authorId') || undefined;
  }
  return undefined;
}

export function parseKuaishouRoomHtml(html: string, fallbackRoomId?: string): LiveSnapshot {
  let state = parseInitialState(html);
  if (!state) {
    const h5State = parseKuaishouH5ShareState(html);
    if (h5State) state = { liveroom: { playList: [h5State] } };
  }
  if (!state) {
    if (looksLikeRiskControl(html)) {
      throw new LivePlatformError('RISK_CONTROL', '快手要求安全验证或触发访问限制，请导入有效 Cookie、配置代理或稍后重试');
    }
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '无法解析快手直播间数据，页面结构可能已变化或当前地址不是主播主页');
  }

  const liveroom = asRecord(state.liveroom);
  const rawPlayList = liveroom?.playList;
  const playList = Array.isArray(rawPlayList) ? rawPlayList : [];
  const activeIndex = Number(liveroom?.activeIndex);
  const activeItem = Number.isInteger(activeIndex) ? asRecord(playList[activeIndex]) : undefined;
  const item = activeItem
    || playList.map(asRecord).find((candidate) => candidate?.errorType || candidate?.liveStream || candidate?.author)
    || playList.map(asRecord).find(Boolean);

  if (!item) {
    if (looksLikeRiskControl(html)) {
      throw new LivePlatformError('RISK_CONTROL', '快手返回了访问限制或风控页面，请导入有效 Cookie、配置代理或稍后重试');
    }
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '快手页面中没有直播间数据，可能是地址无效或页面结构已变化');
  }

  const author = asRecord(item.author) || {};
  const liveStream = asRecord(item.liveStream);
  const anchorName = firstText(
    author.name,
    author.userName,
    author.user_name,
    author.nickname,
    liveStream?.anchorName,
  );
  const authorId = firstText(
    author.id,
    author.eid,
    author.userId,
    author.user_id,
    liveStream?.authorId,
    liveStream?.userId,
  );
  const roomTitle = firstText(liveStream?.caption, liveStream?.title, item.caption, item.title);
  const roomId = fallbackRoomId || authorId;
  const resolvedAt = new Date().toISOString();

  const rawError = item.errorType;
  const errorRecord = asRecord(rawError);
  const errorMessage = errorRecord
    ? firstText(errorRecord.title, errorRecord.content, errorRecord.message)
    : firstText(rawError);
  if (rawError && (typeof rawError === 'string' || typeof rawError === 'object')) {
    if (errorMessage && /不存在|已删除|未找到|房间无效|主播无效/.test(errorMessage)) {
      throw new LivePlatformError('ROOM_NOT_FOUND', `快手直播间或主播不存在：${errorMessage}`, false);
    }
    if (errorMessage && /地区|区域|版权限制/.test(errorMessage)) {
      throw new LivePlatformError('REGION_BLOCKED', `快手直播间受地区限制：${errorMessage}`);
    }
    if (errorMessage && /未开播|尚未开播|直播已结束|已下播/.test(errorMessage)) {
      return {
        isLive: false,
        roomId,
        anchorName,
        roomTitle,
        offlineReason: errorMessage.includes('回放') ? 'replay' : 'ended',
        streams: [],
        resolvedAt,
      };
    }
    throw new LivePlatformError(
      'RISK_CONTROL',
      `快手暂时无法返回直播数据${errorMessage ? `：${errorMessage}` : ''}；请稍后重试，或导入 Cookie、更换代理`,
    );
  }

  if (!Object.prototype.hasOwnProperty.call(item, 'liveStream')) {
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '快手直播间数据缺少 liveStream 字段，页面结构可能已变化');
  }

  const streams = liveStream ? collectStreams(liveStream) : [];
  const livingValue = item.isLiving ?? liveStream?.isLiving ?? liveStream?.living;
  const markedLiving = livingValue === true || livingValue === 1 || livingValue === '1' || livingValue === 'true';
  const replay = /回放/.test(roomTitle || '');

  if (replay) {
    return {
      isLive: false,
      roomId,
      anchorName,
      roomTitle,
      offlineReason: 'replay',
      streams: [],
      resolvedAt,
    };
  }

  if (streams.length > 0 || markedLiving) {
    if (streams.length === 0) {
      throw new LivePlatformError('STREAM_UNAVAILABLE', '快手显示直播中，但没有解析到可用播放地址；可能需要登录或页面结构已变化');
    }
    return {
      isLive: true,
      roomId,
      anchorName,
      roomTitle,
      streams,
      resolvedAt,
    };
  }

  if (!anchorName && !authorId) {
    throw new LivePlatformError(
      'RISK_CONTROL',
      '快手没有返回主播信息，可能触发了访问限制；请导入有效 Cookie、配置代理或稍后重试',
    );
  }

  return {
    isLive: false,
    roomId,
    anchorName,
    roomTitle,
    offlineReason: 'unknown',
    streams: [],
    resolvedAt,
  };
}

export class KuaishouPlatform implements LivePlatformAdapter {
  readonly id = 'kuaishou';
  readonly displayName = '快手直播';
  readonly capabilities = {
    stableRoomMonitoring: true,
    shortLinkSupported: true,
    cookieMode: 'optional' as const,
    qualityLevels: ['source'] as const,
    experimental: true,
    notes: '优先使用 https://live.kuaishou.com/u/主播ID；短链和部分主页可能跳转后失效，遇到“请求过快”时请导入 Cookie 或配置代理。',
  };

  match(inputUrl: URL): LiveUrlMatch | undefined {
    const host = inputUrl.hostname.toLowerCase();
    const parts = inputUrl.pathname.split('/').filter(Boolean);

    if (host === 'live.kuaishou.com' && ['u', 'profile'].includes(parts[0] || '') && parts[1]) {
      return {
        roomId: parts[1],
        canonicalUrl: `https://live.kuaishou.com/u/${encodeURIComponent(parts[1])}`,
      };
    }
    if (host === 'v.kuaishou.com') return {};
    if (host === 'www.kuaishou.com' && parts[0] === 'profile' && parts[1]) {
      return { roomId: parts[1], canonicalUrl: inputUrl.toString() };
    }
    return undefined;
  }

  async resolve(request: LiveResolveRequest, context: LiveResolveContext): Promise<LiveSnapshot> {
    const normalizedInputUrl = normalizeKuaishouShareTarget(request.inputUrl);
    const normalizedCanonicalUrl = request.canonicalUrl
      ? normalizeKuaishouShareTarget(request.canonicalUrl)
      : undefined;
    const preferMobileSharePage = isKuaishouShortShareUrl(normalizedInputUrl);
    const firstTarget = preferMobileSharePage
      ? normalizedInputUrl
      : normalizedCanonicalUrl || normalizedInputUrl;
    let firstHost: string | undefined;
    try {
      firstHost = new URL(firstTarget).hostname.toLowerCase();
    } catch {
      // Registry validation handles invalid input before resolve in production.
    }
    const useMobileSharePage = preferMobileSharePage || firstHost === 'v.kuaishou.com';
    const firstPage = await fetchLivePage(request, context, {
      platformName: '快手',
      userAgent: useMobileSharePage ? KUAISHOU_MOBILE_USER_AGENT : DESKTOP_LIVE_USER_AGENT,
      referer: 'https://live.kuaishou.com/',
    }, firstTarget);
    const firstRoomId = request.roomId || kuaishouUserIdFromUrl(firstPage.finalUrl);

    try {
      const snapshot = parseKuaishouRoomHtml(firstPage.html, firstRoomId);
      if (firstRoomId && kuaishouUserIdFromUrl(firstPage.finalUrl) === firstRoomId) {
        snapshot.canonicalUrl = `https://live.kuaishou.com/u/${encodeURIComponent(firstRoomId)}`;
      }
      return snapshot;
    } catch (error) {
      if (!(error instanceof LivePlatformError) || error.code !== 'PLATFORM_PARSE_CHANGED') throw error;
      if (!firstRoomId) throw error;

      const finalUrl = new URL(firstPage.finalUrl);
      const finalIsLiveProfile = finalUrl.hostname.toLowerCase() === 'live.kuaishou.com'
        && ['u', 'profile'].includes(finalUrl.pathname.split('/').filter(Boolean)[0] || '');
      if (finalIsLiveProfile) throw error;

      const fallbackUrl = `https://live.kuaishou.com/u/${encodeURIComponent(firstRoomId)}`;
      if (fallbackUrl === firstTarget || fallbackUrl === firstPage.finalUrl) throw error;
      const fallbackPage = await fetchLivePage(request, context, {
        platformName: '快手',
        userAgent: DESKTOP_LIVE_USER_AGENT,
        referer: 'https://live.kuaishou.com/',
      }, fallbackUrl);
      const snapshot = parseKuaishouRoomHtml(fallbackPage.html, firstRoomId);
      snapshot.canonicalUrl = `https://live.kuaishou.com/u/${encodeURIComponent(firstRoomId)}`;
      return snapshot;
    }
  }

  getRecordingHeaders(): Record<string, string> {
    return {
      referer: 'https://live.kuaishou.com/',
      'user-agent': DESKTOP_LIVE_USER_AGENT,
    };
  }
}
