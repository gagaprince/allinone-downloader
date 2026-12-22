import type { DownloadTask } from '@downloader/shared';

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie']);

export interface NetscapeCookie {
  domain: string;
  includeSubdomains: boolean;
  path: string;
  secure: boolean;
  expiresAt: number;
  name: string;
  value: string;
  httpOnly: boolean;
}

export function parseNetscapeCookies(content: string): NetscapeCookie[] {
  const cookies: NetscapeCookie[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const httpOnly = rawLine.startsWith('#HttpOnly_');
    const line = httpOnly ? rawLine.slice('#HttpOnly_'.length) : rawLine;
    if (!line || line.startsWith('#')) continue;
    const fields = line.split('\t');
    if (fields.length < 7) continue;
    const [rawDomain, includeSubdomains, rawPath, secure, expires, name, ...valueFields] = fields;
    const domain = rawDomain?.trim().toLowerCase().replace(/^\./, '');
    if (!domain || !name) continue;
    const expiresAt = Number(expires);
    cookies.push({
      domain,
      includeSubdomains: includeSubdomains?.toUpperCase() === 'TRUE',
      path: rawPath || '/',
      secure: secure?.toUpperCase() === 'TRUE',
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
      name,
      value: valueFields.join('\t'),
      httpOnly,
    });
  }
  return cookies;
}

export function serializeNetscapeCookies(cookies: NetscapeCookie[]): string {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const cookie of cookies) {
    const domain = `${cookie.includeSubdomains ? '.' : ''}${cookie.domain}`;
    lines.push([
      `${cookie.httpOnly ? '#HttpOnly_' : ''}${domain}`,
      cookie.includeSubdomains ? 'TRUE' : 'FALSE',
      cookie.path,
      cookie.secure ? 'TRUE' : 'FALSE',
      String(cookie.expiresAt),
      cookie.name,
      cookie.value,
    ].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export function countNetscapeCookies(content: string): number {
  return parseNetscapeCookies(content).length;
}

function domainMatches(hostname: string, cookie: NetscapeCookie): boolean {
  if (hostname === cookie.domain) return true;
  return cookie.includeSubdomains && hostname.endsWith(`.${cookie.domain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || pathname[cookiePath.length] === '/';
}

export function cookieHeaderForUrl(
  content: string,
  urlValue: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string | undefined {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;

  const matching = parseNetscapeCookies(content)
    .filter((cookie) => domainMatches(url.hostname.toLowerCase(), cookie))
    .filter((cookie) => pathMatches(url.pathname || '/', cookie.path))
    .filter((cookie) => !cookie.secure || url.protocol === 'https:')
    .filter((cookie) => cookie.expiresAt === 0 || cookie.expiresAt > nowSeconds)
    .sort((left, right) => right.path.length - left.path.length);
  if (matching.length === 0) return undefined;
  return matching.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

export function cookiesFromHeader(pageUrl: string, cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;

  const lines: string[] = [
    '# Netscape HTTP Cookie File',
    '# Generated temporarily for this download and removed afterwards.',
  ];
  for (const pair of cookieHeader.split(';')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!name || /[\t\r\n]/.test(name) || /[\t\r\n]/.test(value)) continue;
    lines.push([
      url.hostname,
      'FALSE',
      '/',
      url.protocol === 'https:' ? 'TRUE' : 'FALSE',
      '0',
      name,
      value,
    ].join('\t'));
  }
  return lines.length > 2 ? lines.join('\n') : undefined;
}

export function redactTaskForStorage(task: DownloadTask): DownloadTask {
  const requestHeaders = { ...task.requestHeaders };
  for (const name of Object.keys(requestHeaders)) {
    if (SENSITIVE_HEADERS.has(name.toLowerCase())) delete requestHeaders[name];
  }
  return { ...task, requestHeaders };
}

export function publicTask(task: DownloadTask): DownloadTask {
  return { ...task, requestHeaders: {} };
}
