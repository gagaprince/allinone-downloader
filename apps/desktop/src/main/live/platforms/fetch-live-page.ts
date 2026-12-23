import { LivePlatformError, type LiveResolveContext, type LiveResolveRequest } from './types';

export const DESKTOP_LIVE_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

export const MOBILE_LIVE_USER_AGENT = 'ios/7.830 (ios 17.0; ; iPhone 15 (A2846/A3089/A3090/A3092))';

interface FetchLivePageOptions {
  platformName: string;
  userAgent: string;
  referer: string;
  extraHeaders?: Record<string, string>;
}

export interface FetchedLivePage {
  html: string;
  finalUrl: string;
}

export async function fetchLivePage(
  request: LiveResolveRequest,
  context: LiveResolveContext,
  options: FetchLivePageOptions,
  target = request.canonicalUrl || request.inputUrl,
): Promise<FetchedLivePage> {
  let cookie: string | undefined;
  try {
    cookie = await context.getCookieHeader(target);
  } catch {
    // Cookie decryption failure should surface only when the page requires login.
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
        'user-agent': options.userAgent,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: options.referer,
        ...options.extraHeaders,
        ...(cookie ? { cookie } : {}),
      },
    });
  } catch (error) {
    if (context.signal.aborted) throw error;
    const timedOut = error instanceof Error && /timeout|aborted/i.test(error.name + error.message);
    throw new LivePlatformError(
      timedOut ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
      timedOut
        ? `访问${options.platformName}直播间超时，请检查网络或代理后重试`
        : `无法连接${options.platformName}，请检查网络或代理后重试`,
    );
  }

  if (response.status === 401) {
    throw new LivePlatformError('AUTH_REQUIRED', `${options.platformName}要求登录，请在“视频下载器 → 登录态”导入有效 Cookie`);
  }
  if ([403, 412, 429, 461].includes(response.status)) {
    throw new LivePlatformError(
      'RISK_CONTROL',
      `${options.platformName}拒绝了访问（HTTP ${response.status}），请导入 Cookie、配置代理或稍后重试`,
    );
  }
  if (response.status === 404 || response.status === 410) {
    throw new LivePlatformError('ROOM_NOT_FOUND', `${options.platformName}直播间或主播主页不存在，分享链接也可能已经过期`, false);
  }
  if (!response.ok) {
    throw new LivePlatformError('NETWORK_ERROR', `${options.platformName}页面返回 HTTP ${response.status}`);
  }

  return {
    html: await response.text(),
    finalUrl: response.url || target,
  };
}
