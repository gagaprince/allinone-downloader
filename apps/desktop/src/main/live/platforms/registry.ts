import { LivePlatformError, type LivePlatformAdapter, type LiveUrlMatch } from './types';

export class LivePlatformRegistry {
  private readonly adapters = new Map<string, LivePlatformAdapter>();

  register(adapter: LivePlatformAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`直播平台适配器重复注册：${adapter.id}`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): LivePlatformAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): LivePlatformAdapter[] {
    return [...this.adapters.values()];
  }

  match(inputUrl: string): { url: string; adapter: LivePlatformAdapter; match: LiveUrlMatch } {
    let url: URL;
    try {
      const trimmed = inputUrl.trim();
      const extracted = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : trimmed.match(/https?:\/\/[^\s<>"'，。；、）】]+/i)?.[0];
      url = new URL(extracted || inputUrl);
    } catch {
      throw new LivePlatformError('INVALID_URL', '请输入有效的直播间地址', false);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new LivePlatformError('INVALID_URL', '直播间地址必须是 HTTP(S) 链接', false);
    }

    for (const adapter of this.adapters.values()) {
      const match = adapter.match(url);
      if (match) return { url: url.toString(), adapter, match };
    }
    throw new LivePlatformError(
      'UNSUPPORTED_URL',
      `暂不支持这个直播链接；当前已接入${this.adapters.size > 0
        ? [...this.adapters.values()].map((adapter) => adapter.displayName).join('、')
        : '直播平台'}`,
      false,
    );
  }
}
