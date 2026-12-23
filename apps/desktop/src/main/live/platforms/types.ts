import type {
  LiveErrorCode,
  LivePlatformCapabilities,
  LivePlatformInfo,
  LiveQuality,
  LiveSnapshot,
} from '@downloader/shared';

export class LivePlatformError extends Error {
  constructor(
    readonly code: LiveErrorCode,
    message: string,
    readonly retryable = true,
  ) {
    super(message);
    this.name = 'LivePlatformError';
  }
}

export interface LiveResolveRequest {
  inputUrl: string;
  canonicalUrl?: string;
  roomId?: string;
  quality: LiveQuality;
}

export interface LiveResolveContext {
  signal: AbortSignal;
  proxyUrl?: string;
  getCookieHeader(url: string): Promise<string | undefined>;
}

export interface LiveUrlMatch {
  roomId?: string;
  canonicalUrl?: string;
}

export interface LivePlatformAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: LivePlatformCapabilities;

  match(inputUrl: URL): LiveUrlMatch | undefined;

  resolve(
    request: LiveResolveRequest,
    context: LiveResolveContext,
  ): Promise<LiveSnapshot>;

  getRecordingHeaders?(snapshot: LiveSnapshot): Record<string, string>;
}

export function platformInfo(adapter: LivePlatformAdapter): LivePlatformInfo {
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    capabilities: adapter.capabilities,
  };
}
