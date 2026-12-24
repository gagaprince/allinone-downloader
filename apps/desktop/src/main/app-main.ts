import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import path from 'node:path';
import { getAuthFilePath, getConnectionFilePath, getCookieFilePath, getLiveSessionsFilePath, getLiveSubscriptionsFilePath, getTasksFilePath, getUpdatedYtDlpPath, getUserDataDirectory } from './paths';
import { TokenStore, removeConnectionFile, writeConnectionFile } from './storage';
import { SettingsStore, createSettingsStore } from './settings';
import { TaskManager } from './tasks';
import { LocalApiServer } from './server';
import { installNativeBridge, registerIpc } from './ipc';
import type { DownloadTask } from '@downloader/shared';
import { CookieVault } from './cookie-vault';
import { YtDlpUpdater } from './downloader/yt-dlp-updater';
import { configureNetworkProxy } from './network-proxy';
import { LiveManager } from './live/live-manager';
import { LiveStore } from './live/live-store';
import { LivePlatformRegistry } from './live/platforms/registry';
import { DouyinPlatform } from './live/platforms/douyin';
import { KuaishouPlatform } from './live/platforms/kuaishou';
import { RednotePlatform } from './live/platforms/rednote';
import { BilibiliPlatform } from './live/platforms/bilibili';
import { FfmpegLiveRecorder } from './live/ffmpeg-live-recorder';
import { registerLiveIpc } from './live/live-ipc';
import type { LiveEvent } from '@downloader/shared';

app.setName('UniversalDownloader');
app.setPath('userData', getUserDataDirectory());

const hasSingleInstanceLock = app.requestSingleInstanceLock();
let mainWindow: BrowserWindow | null = null;
let apiServer: LocalApiServer | null = null;
let taskManager: TaskManager | null = null;
let liveManager: LiveManager | null = null;
let isQuitting = false;
let shutdownComplete = false;

function broadcastTask(task: DownloadTask): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('task:updated', task);
  }
  apiServer?.broadcast({ type: 'task-updated', task });
}

function broadcastLiveEvent(event: LiveEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('live:event', event);
  }
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    const tokens = new TokenStore(getAuthFilePath());
    await tokens.initialize();
    const settings = createSettingsStore(app.getPath('downloads'));
    await settings.initialize();
    configureNetworkProxy(settings.value.proxyUrl);

    const cookies = new CookieVault(getCookieFilePath(), () => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send('cookies:updated');
      }
    });
    const ytDlpUpdater = new YtDlpUpdater({ targetPath: getUpdatedYtDlpPath() });
    taskManager = new TaskManager(getTasksFilePath(), settings, broadcastTask, cookies);
    await taskManager.initialize();
    const liveRegistry = new LivePlatformRegistry();
    liveRegistry.register(new DouyinPlatform());
    liveRegistry.register(new KuaishouPlatform());
    liveRegistry.register(new RednotePlatform());
    liveRegistry.register(new BilibiliPlatform());
    liveManager = new LiveManager(
      new LiveStore(getLiveSubscriptionsFilePath(), getLiveSessionsFilePath()),
      liveRegistry,
      settings,
      cookies,
      new FfmpegLiveRecorder(),
      broadcastLiveEvent,
    );
    await liveManager.initialize();
    registerLiveIpc(liveManager);
    apiServer = new LocalApiServer(tokens, taskManager, cookies);
    const port = await apiServer.start();
    await writeConnectionFile(getConnectionFilePath(), port);

    registerIpc({
      ipcMain,
      dialog,
      shell,
      settings,
      tasks: taskManager,
      tokens,
      cookies,
      ytDlpUpdater,
      getWindow: () => mainWindow,
    });

    try {
      await installNativeBridge();
    } catch (error) {
      console.warn(
        'Chrome native messaging registration was not completed:',
        error instanceof Error ? error.message : error,
      );
    }

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else mainWindow?.show();
    });
  }).catch((error: unknown) => {
    console.error('Desktop startup failed:', error);
    dialog.showErrorBox('启动失败', error instanceof Error ? error.message : '无法启动下载器');
    app.exit(1);
  });
}

function createWindow(): void {
  const outputDirectory = path.join(app.getAppPath(), 'out');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 920,
    minHeight: 640,
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#f5f7f4',
    webPreferences: {
      preload: path.join(outputDirectory, 'preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const currentUrl = mainWindow?.webContents.getURL();
    if (currentUrl && url !== currentUrl) event.preventDefault();
  });

  if (app.isPackaged) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'",
          ],
        },
      });
    });
  }

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (rendererUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(path.join(outputDirectory, 'renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (isQuitting) return;
  isQuitting = true;

  void (async () => {
    await liveManager?.shutdown();
    await taskManager?.shutdown();
    await apiServer?.stop();
    if (apiServer) {
      await removeConnectionFile(getConnectionFilePath(), apiServer.listeningPort).catch(() => undefined);
    }
    shutdownComplete = true;
    app.quit();
  })();
});
