import os from 'node:os';
import path from 'node:path';

export const APP_DIRECTORY_NAME = 'UniversalDownloader';
export type BrowserTarget = 'chrome' | 'edge';

export function getUserDataDirectory(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.DOWNLOADER_HOME) return path.resolve(env.DOWNLOADER_HOME);

  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_DIRECTORY_NAME);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, APP_DIRECTORY_NAME);
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, APP_DIRECTORY_NAME);
}

export function getAuthFilePath(): string {
  return path.join(getUserDataDirectory(), 'auth.json');
}

export function getSettingsFilePath(): string {
  return path.join(getUserDataDirectory(), 'settings.json');
}

export function getTasksFilePath(): string {
  return path.join(getUserDataDirectory(), 'tasks.json');
}

export function getLiveSubscriptionsFilePath(): string {
  return path.join(getUserDataDirectory(), 'live-subscriptions.json');
}

export function getLiveSessionsFilePath(): string {
  return path.join(getUserDataDirectory(), 'live-sessions.json');
}

export function getCookieFilePath(): string {
  return path.join(getUserDataDirectory(), 'cookies.enc');
}

export function getUpdatedYtDlpPath(): string {
  const fileName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  return path.join(getUserDataDirectory(), 'bin', fileName);
}

export function getConnectionFilePath(): string {
  return path.join(getUserDataDirectory(), 'connection.json');
}

export function getNativeManifestDirectory(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  browser: BrowserTarget = 'chrome',
): string {
  if (platform === 'darwin') {
    if (browser === 'edge') {
      return path.join(home, 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts');
    }
    return path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return browser === 'edge'
      ? path.join(localAppData, 'Microsoft', 'Edge', 'NativeMessagingHosts')
      : path.join(localAppData, 'Google', 'Chrome', 'NativeMessagingHosts');
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(
    configHome,
    browser === 'edge' ? 'microsoft-edge' : 'google-chrome',
    'NativeMessagingHosts',
  );
}

export function getNativeManifestPath(
  platform: NodeJS.Platform = process.platform,
  browser: BrowserTarget = 'chrome',
): string {
  return path.join(getNativeManifestDirectory(platform, os.homedir(), process.env, browser), 'com.universaldownloader.host.json');
}
