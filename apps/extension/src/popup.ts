import type { QualityPreference } from '../../../packages/shared/src/index';

interface CandidateView {
  id: string;
  type: string;
  label: string;
  url: string;
  source: string;
  preferPage?: boolean;
}

interface TabStateResponse {
  ok: boolean;
  enabled: boolean;
  candidates: CandidateView[];
  deepScanning: boolean;
  blobCount: number;
  error?: string;
}

interface MessageResponse {
  ok: boolean;
  error?: string;
  taskId?: string;
  directSources?: string[];
  blobCount?: number;
  importedCount?: number;
  totalCount?: number;
}

const QUALITIES = new Set<QualityPreference>(['best', '1080p', '720p', 'mp4', 'audio']);

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const connection = element<HTMLParagraphElement>('connection');
const pageTitle = element<HTMLHeadingElement>('page-title');
const pageUrl = element<HTMLParagraphElement>('page-url');
const candidatesElement = element<HTMLDivElement>('candidates');
const candidateCount = element<HTMLSpanElement>('candidate-count');
const permissionCard = element<HTMLElement>('permission-card');
const qualitySelect = element<HTMLSelectElement>('quality');
const sendButton = element<HTMLButtonElement>('send');
const deepScanButton = element<HTMLButtonElement>('deep-scan');
const importCookiesButton = element<HTMLButtonElement>('import-cookies');
const messageElement = element<HTMLDivElement>('message');

let activeTab: chrome.tabs.Tab | undefined;
let originPattern: string | undefined;
let pairErrorMessage: string | undefined;

function showMessage(text: string, kind: 'error' | 'success' | 'info'): void {
  messageElement.textContent = text;
  messageElement.className = `message ${kind}`;
}

function clearMessage(): void {
  messageElement.className = 'message hidden';
  messageElement.textContent = '';
}

function sendMessage<T extends MessageResponse>(message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: T | undefined) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message || '扩展后台未响应'));
        return;
      }
      if (!response) {
        reject(new Error('扩展后台没有返回结果'));
        return;
      }
      if (!response.ok) {
        reject(new Error(response.error || '操作失败'));
        return;
      }
      resolve(response);
    });
  });
}

function updateConnection(state: 'connecting' | 'connected' | 'error', text: string): void {
  connection.textContent = text;
  connection.className = state === 'connected' ? 'connected' : state === 'error' ? 'error' : '';
}

async function pair(): Promise<boolean> {
  updateConnection('connecting', '正在连接桌面端…');
  try {
    await sendMessage({ type: 'PAIR' });
    pairErrorMessage = undefined;
    updateConnection('connected', '已连接桌面端 · 本机安全通道');
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : '桌面端未连接';
    pairErrorMessage = `${message}\n请确认已安装并打开万能下载器，然后点击右上角 ↻ 重新连接。`;
    updateConnection('error', message);
    showMessage(pairErrorMessage, 'error');
    return false;
  }
}

function createCandidateElement(candidate: CandidateView, index: number): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'candidate';

  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'media';
  radio.value = candidate.id;
  radio.checked = index === 0;
  if (radio.checked) label.classList.add('selected');
  radio.addEventListener('change', () => {
    candidatesElement.querySelectorAll('.candidate').forEach((item) => item.classList.remove('selected'));
    label.classList.add('selected');
    clearMessage();
  });

  const type = document.createElement('span');
  type.className = 'candidate-type';
  type.textContent = candidate.type === 'hls' ? 'HLS' : candidate.type === 'mp4' ? 'MP4' : 'MEDIA';

  const copy = document.createElement('span');
  copy.className = 'candidate-copy';
  const title = document.createElement('strong');
  title.textContent = candidate.type === 'hls' ? 'HLS 媒体流' : candidate.type === 'mp4' ? 'MP4 媒体请求' : '嗅探到的媒体请求';
  const detail = document.createElement('small');
  detail.textContent = candidate.preferPage
    ? `${candidate.label || '音视频流'} · 发送时使用整个页面解析并合并音轨`
    : candidate.label || candidate.source;
  const resourceUrl = document.createElement('code');
  resourceUrl.className = 'candidate-url';
  resourceUrl.textContent = candidate.url;
  resourceUrl.title = candidate.url;
  copy.append(title, detail, resourceUrl);
  label.append(radio, type, copy);
  return label;
}

function renderCandidates(candidates: CandidateView[]): void {
  candidatesElement.replaceChildren();

  const pageLabel = document.createElement('label');
  pageLabel.className = candidates.length === 0 ? 'candidate selected' : 'candidate';
  const pageRadio = document.createElement('input');
  pageRadio.type = 'radio';
  pageRadio.name = 'media';
  pageRadio.value = 'page';
  pageRadio.checked = candidates.length === 0;
  pageRadio.addEventListener('change', () => {
    candidatesElement.querySelectorAll('.candidate').forEach((item) => item.classList.remove('selected'));
    pageLabel.classList.add('selected');
    clearMessage();
  });
  const pageType = document.createElement('span');
  pageType.className = 'candidate-type';
  pageType.textContent = 'PAGE';
  const pageCopy = document.createElement('span');
  pageCopy.className = 'candidate-copy';
  const pageTitleText = document.createElement('strong');
  pageTitleText.textContent = '整个页面';
  const pageDetail = document.createElement('small');
  pageDetail.textContent = candidates.length > 0
    ? '使用 yt-dlp 解析页面，或选择上方具体媒体流'
    : '交给 yt-dlp 解析；若失败，请播放视频后深度扫描';
  pageCopy.append(pageTitleText, pageDetail);
  pageLabel.append(pageRadio, pageType, pageCopy);
  candidatesElement.append(pageLabel);

  for (const [index, candidate] of candidates.entries()) {
    const item = createCandidateElement(candidate, index);
    candidatesElement.append(item);
  }

  candidateCount.textContent = String(candidates.length);
}

async function refreshState(): Promise<TabStateResponse | undefined> {
  if (!activeTab?.id) return undefined;
  try {
    const response = await sendMessage<TabStateResponse>({ type: 'GET_TAB_STATE', tabId: activeTab.id });
    if (!response.enabled && originPattern) {
      const alreadyGranted = await chrome.permissions.contains({ origins: [originPattern] });
      if (alreadyGranted) {
        await sendMessage({ type: 'ENABLE_TAB', tabId: activeTab.id });
        response.enabled = true;
      }
    }
    renderCandidates(response.candidates || []);
    permissionCard.classList.toggle('hidden', response.enabled || !originPattern);
    deepScanButton.disabled = response.deepScanning;
    deepScanButton.textContent = response.deepScanning ? '正在扫描…' : '深度扫描当前视频';
    if (response.blobCount > 0 && response.candidates.length === 0) {
      showMessage('检测到 blob: 视频。请先播放视频，再点击“深度扫描当前视频”。', 'info');
    }
    return response;
  } catch (error) {
    showMessage(error instanceof Error ? error.message : '无法读取嗅探状态', 'error');
    return undefined;
  }
}

async function ensureSitePermission(scope: 'all' | 'current' = 'all'): Promise<boolean> {
  if (!activeTab?.id || !originPattern) return false;
  const requestedOrigins = scope === 'all' ? ['*://*/*'] : [originPattern];
  const hasPermission = await chrome.permissions.contains({ origins: requestedOrigins });
  if (!hasPermission) {
    const granted = await chrome.permissions.request({ origins: requestedOrigins });
    if (!granted) return false;
  }
  await sendMessage({ type: 'ENABLE_TAB', tabId: activeTab.id });
  permissionCard.classList.add('hidden');
  return true;
}

async function initialize(): Promise<void> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs[0];
  if (!activeTab) {
    pageTitle.textContent = '没有活动标签页';
    sendButton.disabled = true;
    deepScanButton.disabled = true;
    importCookiesButton.disabled = true;
    return;
  }

  pageTitle.textContent = activeTab.title || '当前页面';
  pageUrl.textContent = activeTab.url || '';
  try {
    const url = new URL(activeTab.url || '');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported');
    originPattern = `${url.origin}/*`;
  } catch {
    originPattern = undefined;
    permissionCard.classList.add('hidden');
    sendButton.disabled = true;
    deepScanButton.disabled = true;
    importCookiesButton.disabled = true;
    showMessage('Chrome 内部页面、扩展商店和本地文件页面不支持发送。', 'error');
  }

  const stored = await chrome.storage.local.get('preferredQuality');
  const savedQuality = stored.preferredQuality;
  if (typeof savedQuality === 'string' && QUALITIES.has(savedQuality as QualityPreference)) {
    qualitySelect.value = savedQuality;
  }

  qualitySelect.addEventListener('change', () => {
    void chrome.storage.local.set({ preferredQuality: qualitySelect.value });
  });

  element<HTMLButtonElement>('pair').addEventListener('click', async () => {
    if (await pair()) {
      clearMessage();
      await refreshState();
    }
  });
  element<HTMLButtonElement>('enable-site').addEventListener('click', async () => {
    try {
      const granted = await ensureSitePermission();
      if (granted) {
        showMessage('已一次允许所有网站。新标签页会自动嗅探，无需逐站授权；请刷新当前页面后播放视频。', 'success');
        await refreshState();
      }
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '授权失败', 'error');
    }
  });
  element<HTMLButtonElement>('enable-current').addEventListener('click', async () => {
    try {
      const granted = await ensureSitePermission('current');
      if (granted) {
        showMessage('已允许当前网站。请刷新页面并播放视频，以捕获媒体请求。', 'success');
        await refreshState();
      }
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '授权失败', 'error');
    }
  });

  deepScanButton.addEventListener('click', async () => {
    if (!activeTab?.id) return;
    clearMessage();
    try {
      if (originPattern) await ensureSitePermission();
      await sendMessage({ type: 'DEEP_SCAN', tabId: activeTab.id });
      showMessage('深度扫描已启动，请播放视频并保持当前标签页。30 秒后自动停止。', 'info');
      setTimeout(() => void refreshState(), 2500);
      setTimeout(() => void refreshState(), 6000);
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '无法启动深度扫描', 'error');
    }
  });

  importCookiesButton.addEventListener('click', async () => {
    if (!activeTab?.id || !originPattern) return;
    clearMessage();
    importCookiesButton.disabled = true;
    importCookiesButton.textContent = '等待授权…';
    try {
      const currentUrl = new URL(activeTab.url || '');
      const cookieOrigins = [originPattern];
      if (currentUrl.hostname.startsWith('www.')) {
        cookieOrigins.push(`${currentUrl.protocol}//${currentUrl.hostname.slice(4)}/*`);
      }
      const granted = await chrome.permissions.request({
        permissions: ['cookies'],
        origins: [...new Set(cookieOrigins)],
      });
      if (!granted) throw new Error('未授权读取当前网站 Cookie');
      importCookiesButton.textContent = '导入中…';
      const response = await sendMessage<MessageResponse>({
        type: 'IMPORT_COOKIES',
        tabId: activeTab.id,
      });
      showMessage(
        `已加密导入当前网站 ${response.importedCount || 0} 条 Cookie，并与其他网站记录合并。`,
        'success',
      );
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '导入 Cookie 失败', 'error');
    } finally {
      importCookiesButton.disabled = false;
      importCookiesButton.textContent = '导入当前网站';
    }
  });

  sendButton.addEventListener('click', async () => {
    if (!activeTab?.id) return;
    const selected = candidatesElement.querySelector<HTMLInputElement>('input[name="media"]:checked');
    let sent = false;
    sendButton.disabled = true;
    sendButton.textContent = '发送中…';
    clearMessage();
    try {
      const response = await sendMessage<MessageResponse>({
        type: 'SEND_TASK',
        tabId: activeTab.id,
        candidateId: selected?.value || 'page',
        quality: qualitySelect.value as QualityPreference,
      });
      showMessage('已发送到桌面端，任务正在排队。可打开万能下载器查看进度。', 'success');
      sent = Boolean(response.taskId);
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '发送失败', 'error');
    } finally {
      sendButton.disabled = false;
      sendButton.textContent = sent ? '再次发送到下载器' : '发送到下载器';
    }
  });

  const paired = await pair();
  await refreshState();
  if (!paired && pairErrorMessage) showMessage(pairErrorMessage, 'error');
  try {
    await sendMessage({ type: 'READ_PAGE_VIDEOS', tabId: activeTab.id });
    await refreshState();
  } catch {
    // Restricted pages are already handled above.
  }
}

void initialize().catch((error: unknown) => {
  showMessage(error instanceof Error ? error.message : '扩展初始化失败', 'error');
});
