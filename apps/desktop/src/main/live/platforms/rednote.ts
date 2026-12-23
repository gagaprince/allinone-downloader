import type { LiveSnapshot, LiveStreamCandidate } from '@downloader/shared';
import {
  DESKTOP_LIVE_USER_AGENT,
  MOBILE_LIVE_USER_AGENT,
  fetchLivePage,
} from './fetch-live-page';
import {
  decodeHtmlEntities,
  looksLikeRiskControl,
  pageTitle,
  parseInitialState,
  queryParameter,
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

function isXhsHost(host: string): boolean {
  return host === 'xiaohongshu.com' || host === 'www.xiaohongshu.com';
}

function isXhsShortHost(host: string): boolean {
  return host === 'xhslink.com' || host.endsWith('.xhslink.com');
}

function shouldRetryWithDesktop(index: number, error: unknown): boolean {
  return index === 0 && error instanceof LivePlatformError
    && ['AUTH_REQUIRED', 'RISK_CONTROL', 'PLATFORM_PARSE_CHANGED', 'STREAM_UNAVAILABLE'].includes(error.code);
}

function userIdFromXhsUrl(url: string | URL): string | undefined {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return undefined;
  }
  if (!isXhsHost(parsed.hostname.toLowerCase())) return undefined;

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts[0] === 'user' && parts[1] === 'profile' && parts[2]) return parts[2];
  return parsed.searchParams.get('host_id')
    || parsed.searchParams.get('appuid')
    || parsed.searchParams.get('userId')
    || undefined;
}

function profileUrlFor(sourceUrl: string, userId: string): string | undefined {
  let source: URL;
  try {
    source = new URL(sourceUrl);
  } catch {
    return undefined;
  }
  const parts = source.pathname.split('/').filter(Boolean);
  if (parts[0] === 'user' && parts[1] === 'profile' && parts[2] === userId) return undefined;

  const target = new URL(`https://www.xiaohongshu.com/user/profile/${encodeURIComponent(userId)}`);
  for (const key of ['xsec_token', 'xsec_source', 'host_id', 'appuid']) {
    const value = source.searchParams.get(key);
    if (value) target.searchParams.set(key, value);
  }
  return target.toString();
}

function normalizedProfileUrl(sourceUrl: string): string | undefined {
  try {
    const source = new URL(sourceUrl);
    if (!isXhsHost(source.hostname.toLowerCase())) return undefined;
    const parts = source.pathname.split('/').filter(Boolean);
    if (parts[0] === 'user' && parts[1] === 'profile' && parts[2]) {
      source.protocol = 'https:';
      source.hostname = 'www.xiaohongshu.com';
      source.hash = '';
      return source.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isDirectLiveUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!isXhsHost(parsed.hostname.toLowerCase())) return false;
    const parts = parsed.pathname.split('/').filter(Boolean);
    return (parts[0] === 'hina' && parts[1] === 'livestream' && !!parts[2])
      || (parts[0] === 'livestream' && !!parts[1]);
  } catch {
    return false;
  }
}

function canonicalUrlFromPage(
  finalUrl: string,
  requestedUrl: string,
  previousCanonicalUrl?: string,
): string | undefined {
  return normalizedProfileUrl(finalUrl)
    || normalizedProfileUrl(requestedUrl)
    || normalizedProfileUrl(previousCanonicalUrl || '')
    || (isDirectLiveUrl(finalUrl) ? finalUrl : undefined);
}

function profileDetails(state: PageRecord | undefined, html: string): {
  anchorName?: string;
  profileUserId?: string;
  hasProfile: boolean;
} {
  const user = asRecord(state?.user);
  const pageData = asRecord(user?.userPageData) || asRecord(state?.userPageData);
  const basicInfo = asRecord(pageData?.basicInfo)
    || asRecord(pageData?.userInfo)
    || (pageData && (pageData.nickname || pageData.name || pageData.userId || pageData.redId) ? pageData : undefined);

  const htmlTitle = pageTitle(html);
  const titleMatch = htmlTitle ? /@(.+?)\s*的个人主页/.exec(htmlTitle) : undefined;
  const anchorName = firstText(
    basicInfo?.nickname,
    basicInfo?.userNickname,
    basicInfo?.name,
    pageData?.nickname,
    titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]) : undefined,
  );
  const profileUserId = firstText(basicInfo?.userId, basicInfo?.id, pageData?.userId);
  return {
    anchorName,
    profileUserId,
    hasProfile: Boolean(anchorName || profileUserId),
  };
}

function extractStreams(flvSource: string | undefined): LiveStreamCandidate[] {
  if (!flvSource) return [];
  const match = /\/live\/([^/?#]+)/i.exec(flvSource);
  const rawRoomId = match?.[1]?.replace(/\.(?:flv|m3u8)$/i, '');
  if (!rawRoomId) return [];

  const roomId = encodeURIComponent(rawRoomId);
  const flvUrl = `http://live-source-play.xhscdn.com/live/${roomId}.flv`;
  return [
    {
      protocol: 'flv',
      url: flvUrl,
      quality: 'source',
      videoCodec: 'unknown',
    },
    {
      protocol: 'hls',
      url: flvUrl.replace(/\.flv$/, '.m3u8'),
      quality: 'source',
      videoCodec: 'unknown',
    },
  ];
}

export function parseRednoteRoomHtml(html: string, fallbackRoomId?: string): LiveSnapshot {
  const state = parseInitialState(html);
  const profile = profileDetails(state, html);

  if (!state) {
    if (looksLikeRiskControl(html)) {
      throw new LivePlatformError('RISK_CONTROL', '小红书要求安全验证或访问过于频繁，请导入有效 Cookie、配置代理或稍后重试');
    }
    if (/formula-static\/fe-login|扫码登录|登录后查看|手机号登录/.test(html)) {
      throw new LivePlatformError('AUTH_REQUIRED', '小红书要求登录后才能查看直播状态，请在“视频下载器 → 登录态”导入有效 Cookie');
    }
    if (profile.anchorName) {
      return {
        isLive: false,
        roomId: fallbackRoomId,
        anchorName: profile.anchorName,
        offlineReason: 'unknown',
        streams: [],
        resolvedAt: new Date().toISOString(),
      };
    }
    throw new LivePlatformError(
      'PLATFORM_PARSE_CHANGED',
      '无法解析小红书页面数据；一次性分享短链可能已过期，请改用完整的主播主页或直播间地址',
    );
  }

  const liveStream = asRecord(state.liveStream);
  const roomData = asRecord(liveStream?.roomData);
  const roomInfo = asRecord(roomData?.roomInfo) || asRecord(liveStream?.roomInfo);
  const liveStatus = firstText(liveStream?.liveStatus, roomInfo?.liveStatus);
  const roomTitle = firstText(roomInfo?.roomTitle, roomInfo?.title, liveStream?.roomTitle);
  const deeplink = firstText(roomInfo?.deeplink, roomInfo?.deepLink, roomInfo?.liveLink);
  const anchorFromLink = deeplink ? queryParameter(deeplink, 'host_nickname') : undefined;
  const flvSource = (deeplink ? queryParameter(deeplink, 'flvUrl') : undefined)
    || firstText(roomInfo?.flvUrl, roomInfo?.flvUrlStr, roomInfo?.streamUrl);
  const anchorName = anchorFromLink || profile.anchorName || firstText(roomInfo?.hostNickname, roomInfo?.anchorName);
  const roomId = fallbackRoomId || profile.profileUserId;
  const resolvedAt = new Date().toISOString();
  const replay = liveStatus === 'replay' || /回放/.test(roomTitle || '');

  if (liveStatus && /risk|verify|captcha|风控/i.test(liveStatus)) {
    throw new LivePlatformError('RISK_CONTROL', '小红书直播接口触发访问限制，请导入有效 Cookie、配置代理或稍后重试');
  }
  if (liveStatus && /login|auth/i.test(liveStatus)) {
    throw new LivePlatformError('AUTH_REQUIRED', '小红书登录状态已失效，请重新导入有效 Cookie');
  }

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

  const statusIndicatesSuccess = liveStatus === 'success' || (!liveStatus && !!deeplink);
  if (statusIndicatesSuccess && roomInfo) {
    const streams = extractStreams(flvSource);
    if (streams.length === 0) {
      throw new LivePlatformError('STREAM_UNAVAILABLE', '小红书显示直播中，但没有从直播链接提取到播放地址；可能需要登录或页面结构已变化');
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

  if (liveStatus === 'success') {
    throw new LivePlatformError('PLATFORM_PARSE_CHANGED', '小红书直播数据缺少 roomInfo 字段，页面结构可能已变化');
  }

  if (liveStream || profile.hasProfile) {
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

  if (fallbackRoomId) {
    throw new LivePlatformError(
      'RISK_CONTROL',
      '小红书没有返回主播资料，可能需要登录或已触发访问限制；请导入有效 Cookie、配置代理或稍后重试',
    );
  }

  throw new LivePlatformError(
    'PLATFORM_PARSE_CHANGED',
    '无法识别小红书直播状态；一次性分享短链可能已过期，请改用带 xsec_token 的完整主播主页或直播间地址',
  );
}

export class RednotePlatform implements LivePlatformAdapter {
  readonly id = 'rednote';
  readonly displayName = '小红书直播';
  readonly capabilities = {
    stableRoomMonitoring: true,
    shortLinkSupported: true,
    cookieMode: 'optional' as const,
    qualityLevels: ['source'] as const,
    experimental: true,
    notes: '实验性适配；优先使用带 xsec_token 的完整主播主页。xhslink 短链可能一次性过期，不适合长期循环监控，受限内容需要导入 Cookie。',
  };

  match(inputUrl: URL): LiveUrlMatch | undefined {
    const host = inputUrl.hostname.toLowerCase();
    if (isXhsShortHost(host)) return {};
    if (!isXhsHost(host)) return undefined;

    const parts = inputUrl.pathname.split('/').filter(Boolean);
    if (parts[0] === 'user' && parts[1] === 'profile' && parts[2]) {
      const canonical = new URL(inputUrl.toString());
      canonical.protocol = 'https:';
      canonical.hostname = 'www.xiaohongshu.com';
      canonical.hash = '';
      return {
        roomId: parts[2],
        canonicalUrl: canonical.toString(),
      };
    }

    if (isDirectLiveUrl(inputUrl.toString())) {
      return {
        roomId: userIdFromXhsUrl(inputUrl),
        canonicalUrl: inputUrl.toString(),
      };
    }
    return undefined;
  }

  async resolve(request: LiveResolveRequest, context: LiveResolveContext): Promise<LiveSnapshot> {
    const targets = [...new Set([request.inputUrl, request.canonicalUrl].filter((url): url is string => !!url))];
    let firstOffline: LiveSnapshot | undefined;
    let firstError: unknown;

    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index]!;
      try {
        const snapshot = await this.resolveTarget(request, context, target);
        if (snapshot.isLive) return snapshot;
        if (index === 0) firstOffline = snapshot;
        if (index < targets.length - 1) continue;
        if (firstError && !(firstError instanceof LivePlatformError && firstError.code === 'ROOM_NOT_FOUND')) {
          throw firstError;
        }
        return firstOffline || snapshot;
      } catch (error) {
        if (index === 0) firstError = error;
        if (firstOffline) return firstOffline;
        if (index === targets.length - 1) throw error;
      }
    }

    throw firstError || new LivePlatformError('NETWORK_ERROR', '无法检测小红书直播状态');
  }

  private async resolveTarget(
    request: LiveResolveRequest,
    context: LiveResolveContext,
    target: string,
  ): Promise<LiveSnapshot> {
    const attempts = [
      { userAgent: MOBILE_LIVE_USER_AGENT, referer: 'https://app.xhs.cn/' },
      { userAgent: DESKTOP_LIVE_USER_AGENT, referer: 'https://www.xiaohongshu.com/' },
    ] as const;
    let lastAccessError: unknown;

    for (let index = 0; index < attempts.length; index += 1) {
      const attempt = attempts[index];
      if (!attempt) break;
      const page = await fetchLivePage(request, context, {
        platformName: '小红书',
        userAgent: attempt.userAgent,
        referer: attempt.referer,
        ...(index === 0 ? { extraHeaders: { 'xy-common-params': 'platform=iOS' } } : {}),
      }, target).catch((error: unknown) => {
        if (shouldRetryWithDesktop(index, error)) {
          lastAccessError = error;
          return undefined;
        }
        throw error;
      });
      if (!page) continue;
      const userId = request.roomId || userIdFromXhsUrl(page.finalUrl);

      try {
        const snapshot = parseRednoteRoomHtml(page.html, userId);
        snapshot.canonicalUrl = canonicalUrlFromPage(page.finalUrl, target, request.canonicalUrl);
        if (!snapshot.isLive && !snapshot.anchorName && userId) {
          const profileUrl = profileUrlFor(page.finalUrl, userId);
          if (profileUrl) {
            try {
              const profilePage = await fetchLivePage(request, context, {
                platformName: '小红书',
                userAgent: attempt.userAgent,
                referer: attempt.referer,
              }, profileUrl);
              const profileSnapshot = parseRednoteRoomHtml(profilePage.html, userId);
              if (profileSnapshot.isLive) {
                profileSnapshot.canonicalUrl = canonicalUrlFromPage(
                  profilePage.finalUrl,
                  profileUrl,
                  request.canonicalUrl,
                );
                return profileSnapshot;
              }
              snapshot.anchorName = profileSnapshot.anchorName;
              snapshot.roomTitle = snapshot.roomTitle || profileSnapshot.roomTitle;
            } catch {
              // Anchor enrichment is best-effort; retain the valid offline snapshot.
            }
          }
        }
        return snapshot;
      } catch (error) {
        lastAccessError = error;
        if (!shouldRetryWithDesktop(index, error)) throw error;
      }
    }

    throw lastAccessError;
  }

  getRecordingHeaders(): Record<string, string> {
    return {
      referer: 'https://app.xhs.cn/',
      'user-agent': MOBILE_LIVE_USER_AGENT,
    };
  }
}
