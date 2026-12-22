import {
  CreateTaskInput,
  EXTENSION_ID,
  MediaType,
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  QualityPreference,
  cookiesToNetscape,
  detectMediaType,
  normalizeRequestHeaders,
} from '../../../packages/shared/src/index';
import {
  candidateIdentity,
  isApplicationManifest,
  isIgnorableSegment,
  looksLikeUnknownMedia,
  prioritizeCandidates,
  preferPageResolver,
} from './media-detection';

interface MediaCandidate {
  id: string;
  url: string;
  type: MediaType;
  contentType?: string;
  requestHeaders: Record<string, string>;
  discoveredAt: number;
  source: 'webRequest' | 'debugger' | 'video-element';
}

interface TabObservation {
  enabled: boolean;
  candidates: MediaCandidate[];
  deepScanning: boolean;
  blobCount: number;
}

interface Connection {
  port: number;
  token: string;
}

interface PageVideoResult {
  directSources: string[];
  resourceUrls?: string[];
  blobCount: number;
}

type ExtensionMessage =
  | { type: 'GET_TAB_STATE'; tabId: number }
  | { type: 'ENABLE_TAB'; tabId: number }
  | { type: 'PAIR' }
  | { type: 'READ_PAGE_VIDEOS'; tabId: number }
  | { type: 'DEEP_SCAN'; tabId: number }
  | { type: 'IMPORT_COOKIES'; tabId: number }
  | {
      type: 'SEND_TASK';
      tabId: number;
      candidateId?: string;
      quality: QualityPreference;
    };

const MAX_CANDIDATES = 50;
const DEEP_SCAN_DURATION_MS = 30_000;
const ALL_SITES_ORIGIN = '*://*/*';
const tabs = new Map<number, TabObservation>();
const pendingHeaders = new Map<string, Record<string, string>>();
const requestCandidates = new Map<string, { tabId: number; candidateId: string }>();
const deepScanTimers = new Map<number, ReturnType<typeof setTimeout>>();
let enabledTabIds = new Set<number>();
let allSitesEnabled = false;
let ready: Promise<void>;

function newObservation(enabled = false): TabObservation {
  return { enabled, candidates: [], deepScanning: false, blobCount: 0 };
}

async function initializeEnabledTabs(): Promise<void> {
  try {
    const [stored, hasAllSitesPermission] = await Promise.all([
      chrome.storage.session.get('enabledTabIds'),
      chrome.permissions.contains({ origins: [ALL_SITES_ORIGIN] }).catch(() => false),
    ]);
    const ids = stored.enabledTabIds;
    if (Array.isArray(ids)) enabledTabIds = new Set(ids.filter((id): id is number => typeof id === 'number'));
    allSitesEnabled = hasAllSitesPermission;
  } catch {
    enabledTabIds = new Set();
    allSitesEnabled = false;
  }
}

ready = initializeEnabledTabs();

function observation(tabId: number): TabObservation {
  let state = tabs.get(tabId);
  if (!state) {
    state = newObservation(allSitesEnabled || enabledTabIds.has(tabId));
    tabs.set(tabId, state);
  }
  return state;
}

async function persistEnabledTabs(): Promise<void> {
  await chrome.storage.session.set({ enabledTabIds: [...enabledTabIds] });
}

async function refreshAllSitesPermission(): Promise<void> {
  allSitesEnabled = await chrome.permissions.contains({ origins: [ALL_SITES_ORIGIN] }).catch(() => false);
  if (!allSitesEnabled) return;
  for (const state of tabs.values()) state.enabled = true;
}

function hashUrl(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function candidateTitle(candidate: MediaCandidate): string {
  try {
    const url = new URL(candidate.url);
    const fileName = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
    return fileName || url.hostname;
  } catch {
    return '媒体流';
  }
}

function upsertCandidate(
  tabId: number,
  url: string,
  type: MediaType,
  source: MediaCandidate['source'],
  options: { requestId?: string; contentType?: string; headers?: Record<string, string> } = {},
): MediaCandidate | undefined {
  if (!/^https?:/i.test(url) || isIgnorableSegment(url)) return undefined;
  if (type === 'unknown' && isApplicationManifest(url)) return undefined;
  const state = observation(tabId);
  if (!state.enabled && source === 'webRequest') return undefined;

  const id = hashUrl(candidateIdentity(url));
  let candidate = state.candidates.find((item) => item.id === id);
  if (!candidate) {
    candidate = {
      id,
      url,
      type,
      contentType: options.contentType,
      requestHeaders: options.headers || {},
      discoveredAt: Date.now(),
      source,
    };
    state.candidates.unshift(candidate);
    state.candidates = state.candidates.slice(0, MAX_CANDIDATES);
  } else {
    if (type !== 'unknown') candidate.type = type;
    if (options.contentType) candidate.contentType = options.contentType;
    if (options.headers) candidate.requestHeaders = { ...candidate.requestHeaders, ...options.headers };
    candidate.discoveredAt = Date.now();
  }

  if (options.requestId) {
    requestCandidates.set(options.requestId, { tabId, candidateId: id });
  }
  void chrome.action.setBadgeText({ tabId, text: String(state.candidates.length) }).catch(() => undefined);
  void chrome.action.setBadgeBackgroundColor({ tabId, color: '#176b45' }).catch(() => undefined);
  return candidate;
}

function headersFromChrome(
  headers: chrome.webRequest.HttpHeader[] | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of headers || []) {
    if (header.name && header.value !== undefined) result[header.name] = header.value;
  }
  return normalizeRequestHeaders(result);
}

function contentTypeFromHeaders(
  headers: chrome.webRequest.HttpHeader[] | undefined,
): string | undefined {
  const header = headers?.find((item) => item.name.toLowerCase() === 'content-type');
  return header?.value;
}

async function pairWithDesktop(force = false): Promise<Connection> {
  if (!force) {
    const stored = await chrome.storage.session.get('desktopConnection');
    const connection = stored.desktopConnection as Connection | undefined;
    if (connection && typeof connection.port === 'number' && /^[a-f0-9]{64}$/.test(connection.token)) {
      return connection;
    }
  }

  const response = await new Promise<unknown>((resolve, reject) => {
    chrome.runtime.sendNativeMessage(
      NATIVE_HOST_NAME,
      { type: 'PAIR', protocolVersion: PROTOCOL_VERSION },
      (message) => {
        const error = chrome.runtime.lastError;
        if (error) {
          if (/host not found|not registered/i.test(error.message || '')) {
            reject(new Error('未检测到桌面端或配对组件。若尚未安装，请先安装万能下载器；若已安装，请打开一次桌面端后重试。'));
          } else if (/forbidden|access/i.test(error.message || '')) {
            reject(new Error('扩展 ID 未被桌面端信任。请重新安装桌面端配对后重试。'));
          } else {
            reject(new Error(`无法连接桌面端：${error.message || '未知错误'}`));
          }
          return;
        }
        resolve(message);
      },
    );
  });

  if (
    !response ||
    typeof response !== 'object' ||
    !('ok' in response) ||
    response.ok !== true ||
    !('port' in response) ||
    typeof response.port !== 'number' ||
    !('token' in response) ||
    typeof response.token !== 'string'
  ) {
    const message = response && typeof response === 'object' && 'message' in response
      ? String(response.message)
      : '桌面端返回了无效的配对信息';
    throw new Error(message);
  }

  const connection: Connection = { port: response.port, token: response.token };
  await chrome.storage.session.set({ desktopConnection: connection });
  return connection;
}

async function desktopFetch(
  path: string,
  init: RequestInit,
  retryUnauthorized = true,
  retryNetwork = true,
): Promise<unknown> {
  const connection = await pairWithDesktop();
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${connection.port}${path}`, {
      ...init,
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${connection.token}`,
        'Content-Type': 'application/json',
        'X-Extension-Id': EXTENSION_ID,
        ...(init.headers || {}),
      },
    });
  } catch {
    if (retryNetwork) {
      await chrome.storage.session.remove('desktopConnection');
      try {
        await pairWithDesktop(true);
      } catch (pairError) {
        throw pairError instanceof Error
          ? pairError
          : new Error('无法唤醒桌面端，请确认已安装并手动打开万能下载器');
      }
      return desktopFetch(path, init, retryUnauthorized, false);
    }
    throw new Error('无法连接桌面端。请确认万能下载器已安装并正在运行，然后点击右上角 ↻ 重新连接。');
  }
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && retryUnauthorized) {
    await chrome.storage.session.remove('desktopConnection');
    await pairWithDesktop(true);
    return desktopFetch(path, init, false, retryNetwork);
  }
  if (!response.ok) {
    const message = body && typeof body === 'object' && 'error' in body
      ? String(body.error)
      : `桌面端请求失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return body;
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return undefined;
    void ready.then(() => {
      const state = observation(details.tabId);
      if (!state.enabled) return;
      const detected = detectMediaType(details.url);
      if (detected === 'unknown' && !looksLikeUnknownMedia(details.url, details.type)) return;
      upsertCandidate(details.tabId, details.url, detected, 'webRequest', {
        requestId: details.requestId,
        headers: pendingHeaders.get(details.requestId),
      });
    });
    return undefined;
  },
  { urls: ['<all_urls>'] },
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const headers = headersFromChrome(details.requestHeaders);
    void ready.then(() => {
      const mapping = requestCandidates.get(details.requestId);
      const state = observation(details.tabId);
      if (!state.enabled && !mapping) return;

      pendingHeaders.set(details.requestId, headers);
      if (mapping && mapping.tabId === details.tabId) {
        const candidate = state.candidates.find((item) => item.id === mapping.candidateId);
        if (candidate) candidate.requestHeaders = { ...candidate.requestHeaders, ...headers };
      }
    });
    return undefined;
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return undefined;
    void ready.then(() => {
      const state = observation(details.tabId);
      if (!state.enabled) return;
      const contentType = contentTypeFromHeaders(details.responseHeaders);
      const detected = detectMediaType(details.url, contentType);
      const isStreamSegment = /video\/mp2t|video\/iso\.segment|audio\/mp4/i.test(contentType || '');
      if (detected === 'unknown' && isStreamSegment) return;
      if (detected === 'unknown' && !looksLikeUnknownMedia(details.url, details.type)) return;
      upsertCandidate(details.tabId, details.url, detected, 'webRequest', {
        requestId: details.requestId,
        contentType,
        headers: pendingHeaders.get(details.requestId),
      });
    });
    return undefined;
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders'],
);

function clearRequest(requestId: string): void {
  pendingHeaders.delete(requestId);
  requestCandidates.delete(requestId);
}

chrome.webRequest.onCompleted.addListener((details) => clearRequest(details.requestId), {
  urls: ['<all_urls>'],
});
chrome.webRequest.onErrorOccurred.addListener((details) => clearRequest(details.requestId), {
  urls: ['<all_urls>'],
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  enabledTabIds.delete(tabId);
  const timer = deepScanTimers.get(tabId);
  if (timer) clearTimeout(timer);
  deepScanTimers.delete(tabId);
  void persistEnabledTabs();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    const state = observation(tabId);
    state.candidates = [];
    state.blobCount = 0;
    void chrome.action.setBadgeText({ tabId, text: '' }).catch(() => undefined);
  }
});

chrome.permissions.onAdded.addListener((permissions) => {
  if (permissions.origins?.includes(ALL_SITES_ORIGIN)) void refreshAllSitesPermission();
});

chrome.permissions.onRemoved.addListener((permissions) => {
  if (!permissions.origins?.includes(ALL_SITES_ORIGIN)) return;
  allSitesEnabled = false;
  for (const [tabId, state] of tabs) {
    if (!enabledTabIds.has(tabId)) state.enabled = false;
  }
});

async function readPageVideos(tabId: number): Promise<PageVideoResult> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const videos = Array.from(document.querySelectorAll('video'));
        const directSources: string[] = [];
        let blobCount = 0;
        for (const video of videos) {
          const source = video.currentSrc || video.src;
          if (!source) continue;
          if (source.startsWith('blob:')) blobCount += 1;
          else if (/^https?:/i.test(source)) directSources.push(source);
        }
        const resourceUrls = performance.getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((source) => /^https?:/i.test(source))
          .filter((source) => /videoplayback|\.m3u8(?:[?#]|$)|\.mp4(?:[?#]|$)|\.webm(?:[?#]|$)|\/manifest(?:[?/]|$)|\/playlist(?:[?/]|$)/i.test(source))
          .slice(-30);
        return {
          directSources: [...new Set(directSources)],
          resourceUrls: [...new Set(resourceUrls)],
          blobCount,
        };
      },
    });
    const result = results[0]?.result as PageVideoResult | undefined;
    if (!result) return { directSources: [], resourceUrls: [], blobCount: 0 };
    const state = observation(tabId);
    state.blobCount = result.blobCount;
    for (const source of result.directSources) {
      upsertCandidate(tabId, source, detectMediaType(source), 'video-element');
    }
    for (const source of result.resourceUrls || []) {
      upsertCandidate(tabId, source, detectMediaType(source), 'video-element');
    }
    return result;
  } catch {
    return { directSources: [], resourceUrls: [], blobCount: 0 };
  }
}

async function stopDeepScan(tabId: number): Promise<void> {
  const timer = deepScanTimers.get(tabId);
  if (timer) clearTimeout(timer);
  deepScanTimers.delete(tabId);
  observation(tabId).deepScanning = false;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // The debugger may already be detached by Chrome or the user.
  }
}

async function startDeepScan(tabId: number): Promise<void> {
  const state = observation(tabId);
  if (state.deepScanning) return;
  await chrome.debugger.attach({ tabId }, '1.3');
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
  state.deepScanning = true;
  const timer = setTimeout(() => void stopDeepScan(tabId), DEEP_SCAN_DURATION_MS);
  deepScanTimers.set(tabId, timer);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  const state = tabs.get(source.tabId);
  if (!state?.deepScanning) return;

  if (method === 'Network.requestWillBeSent') {
    const event = params as {
      requestId?: string;
      request?: { url?: string; headers?: Record<string, string> };
      type?: string;
    };
    const url = event.request?.url;
    if (!url) return;
    const headers = normalizeRequestHeaders(event.request?.headers || {});
    if (event.requestId) pendingHeaders.set(event.requestId, headers);
    const detected = detectMediaType(url);
    if (detected === 'unknown' && event.type !== 'Media' && !looksLikeUnknownMedia(url, event.type)) return;
    upsertCandidate(source.tabId, url, detected, 'debugger', {
      requestId: event.requestId,
      headers,
    });
  }

  if (method === 'Network.responseReceived') {
    const event = params as {
      requestId?: string;
      response?: { url?: string; mimeType?: string };
      type?: string;
    };
    const url = event.response?.url;
    if (!url) return;
    const mimeType = event.response?.mimeType;
    const detected = detectMediaType(url, mimeType);
    const hasMediaMimeType = /^(video|audio)\//i.test(mimeType || '');
    if (detected === 'unknown' && !hasMediaMimeType && !looksLikeUnknownMedia(url, event.type)) return;
    upsertCandidate(source.tabId, url, detected, 'debugger', {
      requestId: event.requestId,
      contentType: mimeType,
      headers: event.requestId ? pendingHeaders.get(event.requestId) : undefined,
    });
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId === undefined) return;
  const timer = deepScanTimers.get(source.tabId);
  if (timer) clearTimeout(timer);
  deepScanTimers.delete(source.tabId);
  observation(source.tabId).deepScanning = false;
});

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
  void (async () => {
    await ready;
    switch (message.type) {
      case 'GET_TAB_STATE': {
        const tab = await chrome.tabs.get(message.tabId);
        const state = observation(message.tabId);
        sendResponse({
          ok: true,
          enabled: state.enabled,
          candidates: prioritizeCandidates(state.candidates).map((candidate) => ({
            id: candidate.id,
            type: candidate.type,
            label: candidateTitle(candidate),
            url: candidate.url,
            source: candidate.source,
            preferPage: preferPageResolver(tab.url, candidate),
          })),
          deepScanning: state.deepScanning,
          blobCount: state.blobCount,
        });
        return;
      }
      case 'ENABLE_TAB': {
        enabledTabIds.add(message.tabId);
        observation(message.tabId).enabled = true;
        await refreshAllSitesPermission();
        await persistEnabledTabs();
        sendResponse({ ok: true });
        return;
      }
      case 'PAIR': {
        const connection = await pairWithDesktop(true);
        sendResponse({ ok: true, port: connection.port });
        return;
      }
      case 'READ_PAGE_VIDEOS': {
        const result = await readPageVideos(message.tabId);
        sendResponse({ ok: true, ...result });
        return;
      }
      case 'DEEP_SCAN': {
        await startDeepScan(message.tabId);
        sendResponse({ ok: true });
        return;
      }
      case 'IMPORT_COOKIES': {
        const tab = await chrome.tabs.get(message.tabId);
        if (!tab.url || !/^https?:/i.test(tab.url)) {
          throw new Error('当前页面不支持导入 Cookie，请切换到普通网页标签页');
        }
        const stores = await chrome.cookies.getAllCookieStores();
        const tabStore = stores.find((store) => store.tabIds.includes(message.tabId));
        const cookies = await chrome.cookies.getAll({
          url: tab.url,
          ...(tabStore ? { storeId: tabStore.id } : {}),
        });
        if (cookies.length === 0) {
          throw new Error('当前网站没有可导入的 Cookie；如果视频能直接播放，通常无需登录或导入 Cookie');
        }
        const content = cookiesToNetscape(cookies);
        const result = await desktopFetch('/api/cookies/import', {
          method: 'POST',
          body: JSON.stringify({ content }),
        }) as { imported?: number; total?: number };
        sendResponse({ ok: true, importedCount: result.imported, totalCount: result.total });
        return;
      }
      case 'SEND_TASK': {
        const tab = await chrome.tabs.get(message.tabId);
        if (!tab.url || !/^https?:/i.test(tab.url)) throw new Error('当前页面不支持发送，请切换到普通网页标签页');
        const state = observation(message.tabId);
        const candidate = message.candidateId && message.candidateId !== 'page'
          ? state.candidates.find((item) => item.id === message.candidateId)
          : undefined;
        const usePageResolver = preferPageResolver(tab.url, candidate);
        const input: CreateTaskInput = {
          schemaVersion: 1,
          sourcePageUrl: tab.url,
          pageTitle: tab.title,
          mediaUrl: candidate?.url,
          mediaType: usePageResolver ? 'page' : candidate?.type || 'page',
          requestHeaders: candidate?.requestHeaders || {},
          preferredQuality: message.quality,
        };
        const result = await desktopFetch('/api/tasks', {
          method: 'POST',
          body: JSON.stringify(input),
        }) as { task?: { id?: string } };
        sendResponse({ ok: true, taskId: result.task?.id });
        return;
      }
      default:
        sendResponse({ ok: false, error: '未知的扩展消息' });
    }
  })().catch((error: unknown) => {
    sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : '扩展操作失败，请重试',
    });
  });
  return true;
});
