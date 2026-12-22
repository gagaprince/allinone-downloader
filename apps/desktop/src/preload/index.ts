import { contextBridge, ipcRenderer } from 'electron';
import type {
  CreateTaskInput,
  DesktopApi,
  DownloadTask,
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
