import { contextBridge, ipcRenderer } from 'electron';
import type {
  CreateTaskInput,
  DesktopApi,
  DownloadTask,
  LiveEvent,
  SettingsPatch,
} from '@downloader/shared';

const api: DesktopApi = {
  getSnapshot: () => ipcRenderer.invoke('app:snapshot'),
  preview: (input: CreateTaskInput) => ipcRenderer.invoke('media:preview', input),
  previewPlaylist: (input: CreateTaskInput) => ipcRenderer.invoke('media:preview-playlist', input),
  createTask: (input: CreateTaskInput) => ipcRenderer.invoke('task:create', input),
  createTasks: (inputs: CreateTaskInput[]) => ipcRenderer.invoke('task:create-batch', inputs),
  pauseTask: (id: string) => ipcRenderer.invoke('task:pause', id),
  resumeTask: (id: string) => ipcRenderer.invoke('task:resume', id),
  cancelTask: (id: string) => ipcRenderer.invoke('task:cancel', id),
  retryTask: (id: string) => ipcRenderer.invoke('task:retry', id),
  deleteTasks: (ids: string[], deleteFiles: boolean) =>
    ipcRenderer.invoke('task:delete', ids, deleteFiles),
  clearCompletedTasks: (deleteFiles?: boolean) =>
    ipcRenderer.invoke('task:clear-completed', deleteFiles),
  chooseDirectory: (purpose) => ipcRenderer.invoke('directory:choose', purpose),
  listManagedFiles: () => ipcRenderer.invoke('files:list'),
  moveTaskFiles: (ids, destinationDirectory) =>
    ipcRenderer.invoke('files:move', ids, destinationDirectory),
  updateSettings: (patch: SettingsPatch) => ipcRenderer.invoke('settings:update', patch),
  importCookies: () => ipcRenderer.invoke('cookies:import'),
  checkYtDlpUpdate: () => ipcRenderer.invoke('ytdlp:check-update'),
  updateYtDlp: () => ipcRenderer.invoke('ytdlp:update'),
  openTaskFile: (id: string) => ipcRenderer.invoke('task:open', id),
  showTaskInFolder: (id: string) => ipcRenderer.invoke('task:show-in-folder', id),
  installNativeHost: () => ipcRenderer.invoke('native:install'),
  listLivePlatforms: () => ipcRenderer.invoke('live:list-platforms'),
  listLiveSubscriptions: () => ipcRenderer.invoke('live:list-subscriptions'),
  listLiveSessions: (limit?: number) => ipcRenderer.invoke('live:list-sessions', limit),
  createLiveSubscription: (input) => ipcRenderer.invoke('live:create-subscription', input),
  updateLiveSubscription: (id, patch) => ipcRenderer.invoke('live:update-subscription', id, patch),
  deleteLiveSubscription: (id) => ipcRenderer.invoke('live:delete-subscription', id),
  deleteLiveSessions: (ids, deleteFiles) =>
    ipcRenderer.invoke('live:delete-sessions', ids, deleteFiles),
  checkLiveSubscription: (id) => ipcRenderer.invoke('live:check-subscription', id),
  startLiveMonitor: (id) => ipcRenderer.invoke('live:start-monitor', id),
  stopLiveMonitor: (id) => ipcRenderer.invoke('live:stop-monitor', id),
  recordLiveNow: (id) => ipcRenderer.invoke('live:record-now', id),
  stopLiveRecording: (id) => ipcRenderer.invoke('live:stop-recording', id),
  openLiveSessionFile: (sessionId, fileIndex) =>
    ipcRenderer.invoke('live:open-session-file', sessionId, fileIndex),
  showLiveSessionInFolder: (sessionId, fileIndex) =>
    ipcRenderer.invoke('live:show-session-in-folder', sessionId, fileIndex),
  onLiveEvent: (listener: (event: LiveEvent) => void) => {
    const channel = (_event: Electron.IpcRendererEvent, event: LiveEvent): void => listener(event);
    ipcRenderer.on('live:event', channel);
    return () => ipcRenderer.removeListener('live:event', channel);
  },
  onTaskUpdated: (listener: (task: DownloadTask) => void) => {
    const channel = (_event: Electron.IpcRendererEvent, task: DownloadTask): void => listener(task);
    ipcRenderer.on('task:updated', channel);
    return () => ipcRenderer.removeListener('task:updated', channel);
  },
  onCookiesUpdated: (listener: () => void) => {
    const channel = (): void => listener();
    ipcRenderer.on('cookies:updated', channel);
    return () => ipcRenderer.removeListener('cookies:updated', channel);
  },
};

contextBridge.exposeInMainWorld('downloader', api);
