import { describe, expect, it } from 'vitest';
import { normalizeProxyUrl } from './network-proxy';

describe('download proxy settings', () => {
  it('accepts empty input and adds the HTTP scheme when omitted', () => {
    expect(normalizeProxyUrl(undefined)).toBe('');
    expect(normalizeProxyUrl('  ')).toBe('');
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxyUrl('http://127.0.0.1:7890/')).toBe('http://127.0.0.1:7890');
  });

  it('rejects unsupported protocols, credentials and URL paths', () => {
    expect(() => normalizeProxyUrl('socks5://127.0.0.1:1080')).toThrow('仅支持 HTTP 或 HTTPS 代理');
    expect(() => normalizeProxyUrl('http://user:pass@127.0.0.1:7890')).toThrow('代理凭据');
    expect(() => normalizeProxyUrl('http://127.0.0.1:7890/path')).toThrow('不能包含路径');
    expect(() => normalizeProxyUrl('not a url')).toThrow('代理地址无效');
  });
});
