import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, 'apps/extension/dist');
const extensionId = 'gimobkpapdibobcgpmnofhkiampodplg';
const debuggingPort = 9223;
async function findChromeForTesting(directory, depth = 0) {
  if (depth > 7) return undefined;
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const expectedNames = process.platform === 'darwin'
    ? ['Google Chrome for Testing']
    : process.platform === 'win32'
      ? ['chrome.exe']
      : ['chrome'];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isFile() && expectedNames.includes(entry.name)) return entryPath;
    if (entry.isDirectory()) {
      const found = await findChromeForTesting(entryPath, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

const localChrome = await findChromeForTesting(path.join(root, '.downloader-test/chrome'));
const chromePath = process.env.CHROME_PATH || localChrome || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : 'google-chrome');
const temporaryRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-chrome-e2e-'));
const profileDirectory = path.join(temporaryRoot, 'profile');
const downloadsDirectory = path.join(temporaryRoot, 'downloads');
await fsp.mkdir(profileDirectory, { recursive: true });
await fsp.mkdir(downloadsDirectory, { recursive: true });

const ffmpegPath = path.join(root, 'resources/bin/ffmpeg');
const videoPath = path.join(temporaryRoot, 'sample.mp4');
await new Promise((resolve, reject) => {
  const child = spawn(ffmpegPath, [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', videoPath,
  ], { stdio: 'ignore' });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`FFmpeg exited ${code}`)));
});
const video = await fsp.readFile(videoPath);
const mediaRequests = [];

const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>扩展嗅探测试页</title></head>
<body><h1>Extension media test</h1><video id="video" controls muted autoplay playsinline src="/sample.mp4"></video></body></html>`;

const mediaServer = http.createServer((request, response) => {
  const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  if (pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(pageHtml);
    return;
  }
  if (pathname === '/sample.mp4') {
    mediaRequests.push({ range: request.headers.range || null, referer: request.headers.referer || null });
    const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), video.length - 1) : video.length - 1;
      response.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${video.length}`,
        'Accept-Ranges': 'bytes',
      });
      response.end(video.subarray(start, end + 1));
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': video.length,
      'Accept-Ranges': 'bytes',
    });
    response.end(video);
    return;
  }
  if (pathname === '/master.m3u8') {
    const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nvideo.m3u8\n';
    response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(playlist) });
    response.end(playlist);
    return;
  }
  response.writeHead(404).end();
});
await new Promise((resolve, reject) => {
  mediaServer.once('error', reject);
  mediaServer.listen(0, '127.0.0.1', () => {
    mediaServer.off('error', reject);
    resolve();
  });
});
const mediaAddress = mediaServer.address();
if (!mediaAddress || typeof mediaAddress === 'string') throw new Error('Invalid media server');
const pageUrl = `http://127.0.0.1:${mediaAddress.port}/`;

const manifestSource = path.join(
  os.homedir(),
  process.platform === 'darwin'
    ? 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.universaldownloader.host.json'
    : process.platform === 'win32'
      ? 'AppData/Local/Google/Chrome/NativeMessagingHosts/com.universaldownloader.host.json'
      : '.config/google-chrome/NativeMessagingHosts/com.universaldownloader.host.json',
);
try {
  const nativeDirectory = path.join(profileDirectory, 'NativeMessagingHosts');
  await fsp.mkdir(nativeDirectory, { recursive: true });
  await fsp.copyFile(manifestSource, path.join(nativeDirectory, 'com.universaldownloader.host.json'));
} catch {
  // Chrome also searches the user-level native messaging manifest directory.
}

const chrome = spawn(chromePath, [
  `--user-data-dir=${profileDirectory}`,
  `--load-extension=${extensionPath}`,
  `--disable-extensions-except=${extensionPath}`,
  `--remote-debugging-port=${debuggingPort}`,
  '--remote-allow-origins=*',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-session-crashed-bubble',
  '--disable-features=Translate',
  pageUrl,
], { stdio: 'ignore', detached: process.platform !== 'win32' });

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15_000);
      this.pending.set(id, { resolve, reject, method, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.socket?.close();
  }
}

async function targets() {
  const response = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`);
  if (!response.ok) throw new Error('CDP endpoint unavailable');
  return response.json();
}

async function waitForTarget(predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const matches = (await targets()).filter(predicate);
      if (matches[0]) return matches[0];
    } catch {
      // Chrome's debugging endpoint is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const allTargets = await targets().catch(() => []);
  throw new Error(`Timed out waiting for Chrome extension target: ${allTargets.map((target) => `${target.type}:${target.url}`).join(', ')}`);
}

async function evaluate(connection, expression) {
  await connection.send('Runtime.enable');
  const result = await connection.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'Browser evaluation failed');
  }
  return result.result.value;
}

async function extensionDebugInfo() {
  let extensionsTarget;
  let connection;
  try {
    extensionsTarget = await (await fetch(`http://127.0.0.1:${debuggingPort}/json/new?${encodeURIComponent('chrome://extensions/')}`, { method: 'PUT' })).json();
    connection = new CdpConnection(extensionsTarget.webSocketDebuggerUrl);
    await connection.connect();
    return await evaluate(connection, `new Promise((resolve) => {
      chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }, (items) => {
        const item = items.find((entry) => entry.id === ${JSON.stringify(extensionId)});
        resolve(item ? {
          state: item.state,
          manifestErrors: item.manifestErrors,
          runtimeErrors: item.runtimeErrors,
          views: item.views,
        } : null);
      });
    })`);
  } catch (error) {
    return { debugInfoError: error instanceof Error ? error.message : String(error) };
  } finally {
    connection?.close();
    if (extensionsTarget?.id) {
      await fetch(`http://127.0.0.1:${debuggingPort}/json/close/${extensionsTarget.id}`).catch(() => undefined);
    }
  }
}

async function waitForChromeRuntime(connection, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let pageInfo;
  while (Date.now() < deadline) {
    try {
      const available = await evaluate(connection, `typeof chrome !== 'undefined' && Boolean(chrome.runtime)`);
      if (available) return;
      pageInfo = await evaluate(connection, `({ href: location.href, title: document.title, body: document.body?.innerText?.slice(0, 500), chromeType: typeof chrome })`);
    } catch {
      // The target's initial execution context is still being replaced.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Extension runtime did not become available: ${JSON.stringify(pageInfo)}`);
}

let pageConnection;
let popupConnection;
let serviceWorkerConnection;
let popupTarget;

function debug(message) {
  if (process.env.DEBUG_E2E) console.error(`[e2e] ${message}`);
}

class ExpectedPairFailure extends Error {}

try {
  const pageTarget = await waitForTarget((target) => target.type === 'page' && target.url.startsWith(pageUrl));
  debug('page target ready');
  popupTarget = await (await fetch(`http://127.0.0.1:${debuggingPort}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/popup.html`)}`, { method: 'PUT' })).json();
  pageConnection = new CdpConnection(pageTarget.webSocketDebuggerUrl);
  popupConnection = new CdpConnection(popupTarget.webSocketDebuggerUrl);
  await Promise.all([pageConnection.connect(), popupConnection.connect()]);
  await waitForChromeRuntime(popupConnection);
  debug('popup runtime ready');

  const pairProbe = await evaluate(popupConnection, `new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'PAIR' }, (response) => {
      resolve({ response, error: chrome.runtime.lastError?.message });
    });
  })`);
  if (pairProbe.error || !pairProbe.response?.ok) {
    if (process.env.E2E_EXPECT_PAIR_ERROR === '1') {
      const guidance = pairProbe.response?.error || pairProbe.error;
      if (!guidance) throw new Error('Pair failure simulation did not return guidance');
      console.log(JSON.stringify({ result: 'passed', expectedPairGuidance: guidance }, null, 2));
      throw new ExpectedPairFailure();
    }
    throw new Error(`Background PAIR failed: ${pairProbe.error || JSON.stringify(pairProbe.response)}. Debug: ${JSON.stringify(await extensionDebugInfo())}`);
  }
  if (process.env.E2E_EXPECT_PAIR_ERROR === '1') {
    throw new Error('Expected native host pairing to fail, but it succeeded');
  }
  debug('pair probe passed');

  const workerTarget = await waitForTarget((target) => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${extensionId}/`));
  serviceWorkerConnection = new CdpConnection(workerTarget.webSocketDebuggerUrl);
  await serviceWorkerConnection.connect();
  await waitForChromeRuntime(serviceWorkerConnection);
  debug('worker runtime ready');
  await evaluate(serviceWorkerConnection, `(() => {
    globalThis.__e2eRequests = [];
    chrome.webRequest.onBeforeRequest.addListener((details) => {
      globalThis.__e2eRequests.push({ tabId: details.tabId, url: details.url, type: details.type });
    }, { urls: ['<all_urls>'] });
    return true;
  })()`);

  const nativeResponse = await evaluate(serviceWorkerConnection, `new Promise((resolve) => {
    chrome.runtime.sendNativeMessage('com.universaldownloader.host', { type: 'PING', protocolVersion: 1 }, (response) => {
      resolve({ response, error: chrome.runtime.lastError?.message });
    });
  })`);
  if (nativeResponse.error || !nativeResponse.response?.ok) {
    throw new Error(`Chrome native messaging failed: ${nativeResponse.error || nativeResponse.response?.message || 'unknown'}`);
  }
  debug('native message passed');

  const enabled = await evaluate(popupConnection, `new Promise((resolve, reject) => {
    chrome.tabs.query({}, (tabs) => {
      const tab = tabs.find((item) => item.url && item.url.startsWith(${JSON.stringify(pageUrl)}));
      if (!tab) { reject(new Error('Test tab not found')); return; }
      chrome.runtime.sendMessage({ type: 'ENABLE_TAB', tabId: tab.id }, (response) => {
        resolve({ tabId: tab.id, response, error: chrome.runtime.lastError?.message });
      });
    });
  })`);
  if (enabled.error || !enabled.response?.ok) throw new Error('Could not enable tab observation');
  const tabId = enabled.tabId;
  debug(`tab ${tabId} enabled`);
  await pageConnection.send('Page.bringToFront');
  const permissionState = await evaluate(popupConnection, `chrome.permissions.contains({ origins: [${JSON.stringify(new URL(pageUrl).origin + '/*')}] })`);
  debug(`host permission: ${permissionState}`);

  await pageConnection.send('Page.enable');
  await pageConnection.send('Page.reload', { ignoreCache: true });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const videoState = await evaluate(pageConnection, `(async () => {
    const video = document.querySelector('video');
    if (video) {
      video.muted = true;
      video.src = '/sample.mp4?e2e=' + Date.now();
      video.load();
      void video.play().catch(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return video ? { src: video.currentSrc, error: video.error?.code, readyState: video.readyState, networkState: video.networkState } : null;
  })()`);
  debug(`video state: ${JSON.stringify(videoState)}`);
  const fetchState = await evaluate(pageConnection, `(async () => {
    try {
      const response = await fetch('/sample.mp4?fetchtest=' + Date.now(), { signal: AbortSignal.timeout(8000) });
      const body = await response.arrayBuffer();
      return { status: response.status, bytes: body.byteLength };
    } catch (error) {
      return { error: String(error) };
    }
  })()`);
  debug(`page fetch state: ${JSON.stringify(fetchState)}`);
  await evaluate(pageConnection, `fetch('/master.m3u8?fetchtest=' + Date.now(), { signal: AbortSignal.timeout(8000) }).then((response) => response.text())`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const playlistState = await evaluate(popupConnection, `new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_TAB_STATE', tabId: ${tabId} }, (response) => resolve(response));
  })`);
  const webRequestDebug = await evaluate(serviceWorkerConnection, `globalThis.__e2eRequests`);
  debug(`webRequest events: ${JSON.stringify(webRequestDebug?.filter((event) => event.url.includes('sample.mp4')) || [])}`);
  debug(`media server requests: ${JSON.stringify(mediaRequests)}`);
  debug('page reloaded and played');

  const state = playlistState;
  if (!state?.ok || !Array.isArray(state.candidates) || state.candidates.length === 0) {
    throw new Error(`Passive media sniffing found no candidates: ${JSON.stringify(state)}`);
  }
  if (!state.candidates.some((item) => item.type === 'hls')) {
    throw new Error(`Passive HLS sniffing found no m3u8 candidate: ${JSON.stringify(state.candidates)}`);
  }
  const candidate = state.candidates.find((item) => item.type === 'mp4') || state.candidates[0];
  debug(`found ${state.candidates.length} candidates`);

  let deepScanPassed = false;
  if (process.env.E2E_TEST_DEEP_SCAN === '1') {
    await pageConnection?.send('Page.bringToFront');
    await evaluate(popupConnection, `location.reload(); true`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await waitForChromeRuntime(popupConnection);
    pageConnection?.close();
    pageConnection = undefined;
    await new Promise((resolve) => setTimeout(resolve, 400));
    await evaluate(serviceWorkerConnection, `(() => {
      globalThis.__e2eDetachEvents = [];
      chrome.debugger.onDetach.addListener((source, reason) => {
        globalThis.__e2eDetachEvents.push({ tabId: source.tabId, reason });
      });
      return true;
    })()`);
    await evaluate(popupConnection, `document.getElementById('deep-scan').click(); true`);
    let scanning = false;
    const scanDeadline = Date.now() + 10_000;
    while (Date.now() < scanDeadline) {
      const scanState = await evaluate(popupConnection, `new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_TAB_STATE', tabId: ${tabId} }, resolve);
      })`);
      if (scanState?.deepScanning) { scanning = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!scanning) {
      const message = await evaluate(popupConnection, `document.getElementById('message')?.textContent`);
      const detachEvents = await evaluate(serviceWorkerConnection, `globalThis.__e2eDetachEvents`);
      const targets = await evaluate(serviceWorkerConnection, `new Promise((resolve) => chrome.debugger.getTargets(resolve))`);
      const tabTargets = targets?.filter((target) => target.tabId === tabId);
      throw new Error(`Deep scan did not start: ${message || 'unknown error'}; detach=${JSON.stringify(detachEvents)}; targets=${JSON.stringify(tabTargets)}`);
    }
    const detachDeadline = Date.now() + 35_000;
    while (Date.now() < detachDeadline) {
      const scanState = await evaluate(popupConnection, `new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_TAB_STATE', tabId: ${tabId} }, resolve);
      })`);
      if (!scanState?.deepScanning) { deepScanPassed = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!deepScanPassed) {
      throw new Error('Deep scan did not stop within the 30-second safety window');
    }
    debug('deep scan started and stopped automatically');
  }

  const tasksFilePath = path.join(process.env.DOWNLOADER_HOME || '', 'tasks.json');
  if (!process.env.DOWNLOADER_HOME) throw new Error('DOWNLOADER_HOME must point at the running test desktop instance');

  async function readTasks() {
    try {
      const taskFile = JSON.parse(await fsp.readFile(tasksFilePath, 'utf8'));
      return Array.isArray(taskFile.tasks) ? taskFile.tasks : [];
    } catch {
      return [];
    }
  }

  const knownTaskIds = new Set((await readTasks()).map((task) => task.id));
  let oldDesktopPid;
  let wakeVerified = false;
  if (process.env.E2E_RESTART_DESKTOP === '1') {
    const connectionPath = path.join(process.env.DOWNLOADER_HOME, 'connection.json');
    oldDesktopPid = JSON.parse(await fsp.readFile(connectionPath, 'utf8')).pid;
    process.kill(oldDesktopPid, 'SIGTERM');
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        process.kill(oldDesktopPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 250));
      } catch (error) {
        if (error.code === 'ESRCH') break;
        throw error;
      }
    }
    try { process.kill(oldDesktopPid, 'SIGKILL'); } catch { /* already stopped */ }
    await new Promise((resolve) => setTimeout(resolve, 800));
    debug(`desktop ${oldDesktopPid} stopped before send`);
  }

  let taskId;
  let popupClick = false;
  if (process.env.E2E_CLICK_UI === '1') {
    await evaluate(popupConnection, `location.reload(); true`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await waitForChromeRuntime(popupConnection);
    const selector = `input[name="media"][value="${candidate.id}"]`;
    const ready = await evaluate(popupConnection, `new Promise((resolve) => {
      const deadline = Date.now() + 12000;
      const timer = setInterval(() => {
        const radio = document.querySelector(${JSON.stringify(selector)});
        if (radio) { clearInterval(timer); resolve(true); return; }
        if (Date.now() > deadline) { clearInterval(timer); resolve(false); }
      }, 150);
    })`);
    if (!ready) throw new Error('Popup did not render the discovered candidate after reload');
    popupClick = await evaluate(popupConnection, `(() => {
      const radio = document.querySelector(${JSON.stringify(selector)});
      const button = document.getElementById('send');
      if (!radio || !button) return false;
      radio.click();
      button.click();
      return true;
    })()`);
    if (!popupClick) throw new Error('Could not click the popup send button');

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !taskId) {
      const tasks = await readTasks();
      const created = tasks.find((task) => !knownTaskIds.has(task.id) && task.mediaUrl === candidate.url);
      if (created) taskId = created.id;
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!taskId) {
      const popupMessage = await evaluate(popupConnection, `({ text: document.getElementById('message')?.textContent, className: document.getElementById('message')?.className })`);
      throw new Error(`Popup click did not create a task: ${JSON.stringify(popupMessage)}`);
    }
  } else {
    const sent = await evaluate(popupConnection, `new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: 'SEND_TASK',
        tabId: ${tabId},
        candidateId: ${JSON.stringify(candidate.id)},
        quality: 'best'
      }, (response) => resolve({ response, error: chrome.runtime.lastError?.message }));
    })`);
    if (sent.error || !sent.response?.ok || !sent.response.taskId) {
      throw new Error(`Extension task creation failed: ${sent.error || sent.response?.error || 'unknown'}`);
    }
    taskId = sent.response.taskId;
  }
  debug(`task ${taskId} created`);

  if (oldDesktopPid) {
    const connectionPath = path.join(process.env.DOWNLOADER_HOME, 'connection.json');
    const newPid = JSON.parse(await fsp.readFile(connectionPath, 'utf8').catch(() => '{}')).pid;
    wakeVerified = Boolean(newPid && newPid !== oldDesktopPid);
  }

  let completedTask;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const taskFile = JSON.parse(await fsp.readFile(tasksFilePath, 'utf8'));
    const task = taskFile.tasks.find((item) => item.id === taskId);
    if (task?.status === 'completed') { completedTask = task; break; }
    if (task?.status === 'failed' || task?.status === 'canceled') {
      throw new Error(`Desktop task ${task.status}: ${task.error || 'no error'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!completedTask) throw new Error('Timed out waiting for desktop download completion');
  if (completedTask.sourcePageUrl !== pageUrl) {
    throw new Error(`Task source page mismatch: ${completedTask.sourcePageUrl}`);
  }
  if (completedTask.pageTitle !== '扩展嗅探测试页') {
    throw new Error(`Task page title mismatch: ${completedTask.pageTitle}`);
  }
  const stat = await fsp.stat(completedTask.filePath);

  console.log(JSON.stringify({
    result: 'passed',
    nativeMessaging: true,
    popupClick,
    wakeAfterDesktopExit: wakeVerified,
    deepScanPassed,
    candidates: state.candidates.length,
    candidateTypes: [...new Set(state.candidates.map((item) => item.type))],
    selectedType: candidate.type,
    sourcePageUrl: completedTask.sourcePageUrl,
    pageTitle: completedTask.pageTitle,
    taskId,
    status: completedTask.status,
    bytes: stat.size,
    filePath: completedTask.filePath,
  }, null, 2));
} catch (error) {
  if (!(error instanceof ExpectedPairFailure)) {
    const debug = await extensionDebugInfo().catch((debugError) => ({ error: String(debugError) }));
    console.error(error instanceof Error ? error.message : error);
    console.error('Extension debug info:', JSON.stringify(debug, null, 2));
    process.exitCode = 1;
  }
} finally {
  pageConnection?.close();
  popupConnection?.close();
  serviceWorkerConnection?.close();
  mediaServer.close();
  if (popupTarget?.id) {
    await fetch(`http://127.0.0.1:${debuggingPort}/json/close/${popupTarget.id}`).catch(() => undefined);
  }
  if (chrome.pid) {
    if (process.platform !== 'win32') {
      try { process.kill(-chrome.pid, 'SIGTERM'); } catch { chrome.kill('SIGTERM'); }
    } else {
      chrome.kill();
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await fsp.rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
}
process.exit(process.exitCode || 0);
