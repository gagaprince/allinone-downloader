import { ipcMain, shell } from 'electron';
import type { LiveManager } from './live-manager';

export function registerLiveIpc(live: LiveManager): void {
  ipcMain.handle('live:list-platforms', async () => live.listPlatforms());
  ipcMain.handle('live:list-subscriptions', async () => live.listSubscriptions());
  ipcMain.handle('live:list-sessions', async (_event, limit?: number) => live.listSessions(limit));
  ipcMain.handle('live:create-subscription', async (_event, input) => live.createSubscription(input));
  ipcMain.handle('live:update-subscription', async (_event, id: string, patch) => live.updateSubscription(id, patch));
  ipcMain.handle('live:delete-subscription', async (_event, id: string) => {
    await live.deleteSubscription(id);
  });
  ipcMain.handle('live:delete-sessions', async (_event, ids: string[], deleteFiles: boolean) =>
    live.deleteSessions(ids, deleteFiles));
  ipcMain.handle('live:check-subscription', async (_event, id: string) => live.checkNow(id));
  ipcMain.handle('live:start-monitor', async (_event, id: string) => live.startMonitor(id));
  ipcMain.handle('live:stop-monitor', async (_event, id: string) => live.stopMonitor(id));
  ipcMain.handle('live:record-now', async (_event, id: string) => live.recordNow(id));
  ipcMain.handle('live:stop-recording', async (_event, id: string) => live.stopRecording(id));

  ipcMain.handle('live:open-session-file', async (_event, sessionId: string, fileIndex?: number) => {
    const session = live.getSession(sessionId);
    if (!session?.files.length) throw new Error('这场直播还没有可打开的文件');
    const preferred = session.files.find((file) => file.format === 'mp4') || session.files[0];
    const file = (fileIndex !== undefined && Number.isInteger(fileIndex) && fileIndex >= 0
      ? session.files[fileIndex]
      : undefined) || preferred;
    if (!file) throw new Error('没有可打开的录制文件');
    const error = await shell.openPath(file.path);
    if (error) throw new Error(error);
  });

  ipcMain.handle('live:show-session-in-folder', (_event, sessionId: string, fileIndex?: number) => {
    const session = live.getSession(sessionId);
    const file = (fileIndex !== undefined && Number.isInteger(fileIndex) && fileIndex >= 0
      ? session?.files[fileIndex]
      : undefined) || session?.files.find((item) => item.format === 'mp4') || session?.files[0];
    if (!file) throw new Error('这场直播还没有录制文件');
    shell.showItemInFolder(file.path);
  });
}
