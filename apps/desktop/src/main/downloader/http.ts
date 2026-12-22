import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class HttpDownloadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'HttpDownloadError';
  }
}

export type RequestHeadersSource =
  | Record<string, string>
  | ((url: string) => Record<string, string> | Promise<Record<string, string>>);

async function resolveHeaders(
  source: RequestHeadersSource | undefined,
  url: string,
): Promise<Record<string, string> | undefined> {
  if (typeof source === 'function') return source(url);
  return source;
}

function removeSensitiveQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '资源地址';
  }
}

export function redactSensitiveText(value: string, maxLength = 500): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => removeSensitiveQuery(url))
    .replace(/\b(cookie|authorization)\s*[:=]\s*[^\r\n]+/gi, '$1=[已隐藏]')
    .slice(0, maxLength);
}

export function safeHttpError(error: unknown, url?: string): string {
  if (error instanceof HttpDownloadError) return error.message;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '下载已取消';
    if (error.name === 'TimeoutError' || /aborted due to timeout|timeout/i.test(error.message)) {
      return '媒体请求超时，可能是当前网络到视频 CDN 较慢；请检查网络或在下载器设置中配置 HTTP 代理后重试';
    }
    const target = url ? `（${removeSensitiveQuery(url)}）` : '';
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTFOUND') return `无法解析下载服务器${target}`;
    if (code === 'ECONNREFUSED') return `下载服务器拒绝连接${target}`;
    if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return `连接下载服务器超时${target}`;
    if (code === 'ENOSPC') return '磁盘空间不足，请清理后重试';
    if (error instanceof TypeError && /fetch failed|network error/i.test(error.message)) {
      return `网络请求失败${target}，请检查网络后重试`;
    }
    return redactSensitiveText(error.message) || '下载失败，请重试';
  }
  return '下载失败，请重试';
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

export async function fetchWithRetry(
  url: string,
  options: {
    headers?: RequestHeadersSource;
    signal?: AbortSignal;
    timeoutMs?: number;
    retries?: number;
    method?: 'GET' | 'HEAD';
    allowedStatuses?: number[];
  } = {},
): Promise<Response> {
  const retries = options.retries ?? 2;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const headers = await resolveHeaders(options.headers, url);
      const response = await fetch(url, {
        method: options.method || 'GET',
        headers,
        redirect: 'follow',
        signal,
      });
      if (!response.ok && !options.allowedStatuses?.includes(response.status)) {
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        await response.body?.cancel().catch(() => undefined);
        throw new HttpDownloadError(
          response.status === 403
            ? '服务器拒绝访问（HTTP 403），请回到原网页重新嗅探或刷新登录状态'
            : response.status === 404 || response.status === 410
              ? '媒体地址已失效（HTTP 404/410），请回到原网页重新嗅探'
              : `下载服务器返回 HTTP ${response.status}`,
          response.status,
          retryable,
        );
      }
      return response;
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof HttpDownloadError
          ? error.retryable
          : !(error instanceof DOMException && error.name === 'AbortError') &&
            !(error instanceof Error && error.name === 'AbortError');
      if (!retryable || attempt >= retries) break;
      await sleep(Math.min(500 * 2 ** attempt, 4_000), options.signal);
    }
  }

  throw lastError;
}

export async function downloadToFile(
  url: string,
  destination: string,
  options: {
    headers?: RequestHeadersSource;
    signal?: AbortSignal;
    expectedBytes?: number;
    resume?: boolean;
    onStart?: (bytes: number, totalBytes?: number) => void;
    onBytes?: (bytes: number, totalBytes?: number) => void;
  } = {},
): Promise<{ bytes: number; totalBytes?: number; contentType?: string }> {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const existingBytes = options.resume
    ? await fsp.stat(destination).then((stat) => stat.size).catch(() => 0)
    : 0;
  const headers = existingBytes > 0
    ? async (requestUrl: string) => ({
        ...(typeof options.headers === 'function' ? await options.headers(requestUrl) : options.headers),
        range: `bytes=${existingBytes}-`,
      })
    : options.headers;
  const response = await fetchWithRetry(url, {
    headers,
    signal: options.signal,
    allowedStatuses: [416],
  });

  if (response.status === 416) {
    await response.body?.cancel().catch(() => undefined);
    if (existingBytes > 0) {
      await fsp.rm(destination, { force: true });
      return downloadToFile(url, destination, { ...options, resume: false });
    }
    throw new HttpDownloadError('下载服务器拒绝了无效的字节范围');
  }

  const resumed = response.status === 206 && existingBytes > 0;
  const contentRange = response.headers.get('content-range');
  const rangeTotal = contentRange?.match(/\/(\d+)$/)?.[1];
  const responseBytes = Number(response.headers.get('content-length')) || 0;
  const totalBytes = rangeTotal
    ? Number(rangeTotal)
    : responseBytes + (resumed ? existingBytes : 0) || options.expectedBytes;
  const contentType = response.headers.get('content-type') || undefined;
  if (!response.body) throw new HttpDownloadError('服务器没有返回可下载的内容');

  let bytes = resumed ? existingBytes : 0;
  options.onStart?.(bytes, totalBytes);
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
  body.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    options.onBytes?.(chunk.length, totalBytes);
  });

  try {
    await pipeline(body, fs.createWriteStream(destination, { flags: resumed ? 'a' : 'w', mode: 0o600 }));
  } catch (error) {
    if (!options.resume) await fsp.rm(destination, { force: true }).catch(() => undefined);
    throw error;
  }
  return { bytes, totalBytes, contentType };
}

export async function readResponseBuffer(
  url: string,
  options: { headers?: RequestHeadersSource; signal?: AbortSignal; retries?: number } = {},
): Promise<{ buffer: Buffer; finalUrl: string; contentType?: string }> {
  const response = await fetchWithRetry(url, options);
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    buffer,
    finalUrl: response.url || url,
    contentType: response.headers.get('content-type') || undefined,
  };
}
