import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici';

let proxyAgent: ProxyAgent | undefined;

export function normalizeProxyUrl(input: string | undefined): string {
  const value = input?.trim();
  if (!value) return '';

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    throw new Error('代理地址无效，请填写类似 http://127.0.0.1:7890 的地址');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅支持 HTTP 或 HTTPS 代理');
  }
  if (url.username || url.password) {
    throw new Error('请使用不需要账号密码的本地代理；不要在设置中填写代理凭据');
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('代理地址不能包含路径、查询参数或锚点');
  }

  return url.origin;
}

export function defaultProxyFromEnvironment(): string {
  const value =
    process.env.DOWNLOADER_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  try {
    return normalizeProxyUrl(value);
  } catch {
    return '';
  }
}

export function configureNetworkProxy(proxyUrl: string | undefined): string {
  const normalized = normalizeProxyUrl(proxyUrl);
  const previous = proxyAgent;
  proxyAgent = undefined;

  if (normalized) {
    proxyAgent = new ProxyAgent(normalized);
    setGlobalDispatcher(proxyAgent);
  } else {
    setGlobalDispatcher(new Agent());
  }

  if (previous) void previous.close().catch(() => undefined);
  return normalized;
}
