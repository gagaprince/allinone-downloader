import { BrowserWindow, Dialog, IpcMain, OpenDialogOptions, Shell, app } from 'electron';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CreateTaskInput,
  DirectoryPurpose,
  QualityPreference,
  SettingsPatch,
} from '@downloader/shared';
import { SettingsStore } from './settings';
import { TaskManager } from './tasks';
import { TokenStore } from './storage';
import { findFfmpeg, findYtDlp } from './downloader/binaries';
import { getNativeManifestPath, getUserDataDirectory } from './paths';
import { createDevelopmentHostLauncher, writeNativeManifest } from './native-manifest';
import { CookieVault } from './cookie-vault';
import type { YtDlpUpdater } from './downloader/yt-dlp-updater';
import { configureNetworkProxy } from './network-proxy';

const QUALITIES = new Set<QualityPreference>(['best', '1080p', '720p', 'mp4', 'audio']);

interface IpcDependencies {
  ipcMain: IpcMain;
  dialog: Dialog;
  shell: Shell;
  settings: SettingsStore;
  tasks: TaskManager;
  tokens: TokenStore;
  cookies: CookieVault;
  ytDlpUpdater: YtDlpUpdater;
  getWindow: () => BrowserWindow | null;
}

export async function installNativeBridge(): Promise<string> {
  let hostExecutablePath = process.execPath;
  if (!app.isPackaged) {
    const launcherPath = await createDevelopmentHostLauncher({
      electronPath: process.execPath,
      nativeHostEntryPath: path.join(app.getAppPath(), 'out/main/native-host.js'),
      userDataDirectory: getUserDataDirectory(),
      appPath: app.getAppPath(),
    });
    hostExecutablePath = launcherPath;
  }
  const common = { hostExecutablePath };
  const [chromePath] = await Promise.all([
    writeNativeManifest({ ...common, browser: 'chrome' }),
    writeNativeManifest({ ...common, browser: 'edge' }),
  ]);
  return chromePath;
}

export function registerIpc(dependencies: IpcDependencies): void {
  const { ipcMain, dialog, shell, settings, tasks, cookies, ytDlpUpdater } = dependencies;

  ipcMain.handle('app:snapshot', async () => ({
    settings: settings.value,
    tasks: tasks.list(),
    appInfo: {
      version: app.getVersion(),
      platform: process.platform,
      extensionId: 'gimobkpapdibobcgpmnofhkiampodplg',
      userDataDirectory: getUserDataDirectory(),
      ytDlpAvailable: Boolean(findYtDlp()),
      ffmpegAvailable: Boolean(findFfmpeg()),
      cookieConfigured: await cookies.hasCookies(),
      nativeManifestPath: getNativeManifestPath(),
      edgeNativeManifestPath: getNativeManifestPath(process.platform, 'edge'),
    },
  }));

  ipcMain.handle('media:preview', async (_event, input: CreateTaskInput) => {
    return tasks.preview(input);
  });

  ipcMain.handle('media:preview-playlist', async (_event, input: CreateTaskInput) => {
    return tasks.previewPlaylist(input);
  });

  ipcMain.handle('task:create', async (_event, input: CreateTaskInput) => {
    const task = await tasks.create(input);
    await settings.rememberOutputDirectory('task', task.outputDirectory).catch(() => undefined);
    return task;
  });
  ipcMain.handle('task:create-batch', async (_event, inputs: CreateTaskInput[]) => {
    const created = await tasks.createMany(inputs);
    if (created[0]) {
      await settings.rememberOutputDirectory('task', created[0].outputDirectory).catch(() => undefined);
    }
    return created;
  });
  ipcMain.handle('task:pause', async (_event, id: string) => tasks.pause(id));
  ipcMain.handle('task:resume', async (_event, id: string) => tasks.resume(id));
  ipcMain.handle('task:cancel', async (_event, id: string) => tasks.cancel(id));
  ipcMain.handle('task:retry', async (_event, id: string) => tasks.retry(id));
  ipcMain.handle('task:delete', async (_event, ids: string[], deleteFiles: boolean) =>
    tasks.deleteTasks(ids, deleteFiles));
  ipcMain.handle('task:clear-completed', async (_event, deleteFiles?: boolean) =>
    tasks.clearCompleted(deleteFiles === true));
  ipcMain.handle('files:list', async () => {
    const files = await Promise.all(tasks.list()
      .filter((task) => task.status === 'completed' && task.filePath)
      .map(async (task) => {
        const filePath = task.filePath!;
        const stat = await fsp.stat(filePath).catch(() => undefined);
        return {
          taskId: task.id,
          title: task.pageTitle,
          path: filePath,
          directory: path.dirname(filePath),
          size: stat?.size,
          exists: Boolean(stat?.isFile()),
          updatedAt: task.updatedAt,
        };
      }));
    return files.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  });
  ipcMain.handle('files:move', async (_event, ids: string[], destinationDirectory: string) =>
    tasks.moveCompletedFiles(ids, destinationDirectory));

  ipcMain.handle('directory:choose', async (_event, purpose: DirectoryPurpose = 'default') => {
    if (!['default', 'task', 'move'].includes(purpose)) throw new Error('目录选择用途无效');
    const title = purpose === 'default'
      ? '选择默认下载目录'
      : purpose === 'move'
        ? '选择文件移动目标文件夹'
        : '选择本次任务的下载目录';
    const window = dependencies.getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, {
          title,
          defaultPath: settings.value.outputDirectory,
          properties: ['openDirectory', 'createDirectory'],
        })
      : await dialog.showOpenDialog({
          title,
          defaultPath: settings.value.outputDirectory,
          properties: ['openDirectory', 'createDirectory'],
        });
    if (result.canceled || !result.filePaths[0]) return null;
    const directory = result.filePaths[0];
    if (purpose === 'default') await settings.update({ outputDirectory: directory });
    else settings.authorizeDirectory(directory);
    return directory;
  });

  ipcMain.handle('settings:update', async (_event, patch: SettingsPatch) => {
    if (patch.preferredQuality && !QUALITIES.has(patch.preferredQuality)) {
      throw new Error('无效的清晰度选项');
    }
    const updated = await settings.update({
      preferredQuality: patch.preferredQuality,
      outputDirectory: patch.outputDirectory,
      proxyUrl: patch.proxyUrl,
    });
    if (patch.proxyUrl !== undefined) configureNetworkProxy(updated.proxyUrl);
    return updated;
  });

  ipcMain.handle('cookies:import', async () => {
    const window = dependencies.getWindow();
    const options: OpenDialogOptions = {
      title: '导入 Netscape Cookies.txt',
      properties: ['openFile'] as const,
      filters: [{ name: 'Cookies 文本文件', extensions: ['txt'] }],
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return cookies.importFromFile(result.filePaths[0]);
  });

  ipcMain.handle('ytdlp:check-update', async () => ytDlpUpdater.check());

  ipcMain.handle('ytdlp:update', async () => {
    if (tasks.hasPendingWork()) throw new Error('请等待正在进行或排队的任务结束后再更新下载内核');
    tasks.setPaused(true);
    try {
      return await ytDlpUpdater.update();
    } finally {
      tasks.setPaused(false);
    }
  });

  ipcMain.handle('task:open', async (_event, id: string) => {
    const task = tasks.get(id);
    if (!task?.filePath) throw new Error('文件尚未下载完成');
    const error = await shell.openPath(task.filePath);
    if (error) throw new Error(error);
  });

  ipcMain.handle('task:show-in-folder', (_event, id: string) => {
    const task = tasks.get(id);
    if (!task?.filePath) throw new Error('文件尚未下载完成');
    shell.showItemInFolder(task.filePath);
  });

  ipcMain.handle('native:install', async () => installNativeBridge());
}
