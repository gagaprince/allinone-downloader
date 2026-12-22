import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { EXTENSION_ID, NATIVE_HOST_NAME } from '@downloader/shared';
import { ensurePrivateDirectory } from './storage';
import { getNativeManifestDirectory, getNativeManifestPath, type BrowserTarget } from './paths';

const execFileAsync = promisify(execFile);

export interface NativeManifestOptions {
  hostExecutablePath: string;
  manifestDirectory?: string;
  platform?: NodeJS.Platform;
  browser?: BrowserTarget;
}

function registryKey(browser: BrowserTarget): string {
  const browserPath = browser === 'edge' ? 'Microsoft\\Edge' : 'Google\\Chrome';
  return `HKCU\\Software\\${browserPath}\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
}

export async function writeNativeManifest(options: NativeManifestOptions): Promise<string> {
  const platform = options.platform || process.platform;
  const browser = options.browser || 'chrome';
  const directory = options.manifestDirectory || getNativeManifestDirectory(platform, undefined, undefined, browser);
  const manifestPath = path.join(directory, `${NATIVE_HOST_NAME}.json`);
  await ensurePrivateDirectory(directory);

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Universal Downloader local pairing and task bridge',
    path: options.hostExecutablePath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });

  if (platform === 'win32') {
    await execFileAsync('reg.exe', [
      'add',
      registryKey(browser),
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      manifestPath,
      '/f',
    ]);
  }

  return manifestPath;
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quoteWindows(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export async function createDevelopmentHostLauncher(options: {
  electronPath: string;
  nativeHostEntryPath: string;
  userDataDirectory: string;
  appPath: string;
  platform?: NodeJS.Platform;
}): Promise<string> {
  const platform = options.platform || process.platform;
  await ensurePrivateDirectory(options.userDataDirectory);

  if (platform === 'win32') {
    const launcherPath = path.join(options.userDataDirectory, 'native-host.cmd');
    const content = [
      '@echo off',
      'set ELECTRON_RUN_AS_NODE=1',
      `set DOWNLOADER_HOME=${options.userDataDirectory}`,
      `set DOWNLOADER_ELECTRON_PATH=${options.electronPath}`,
      `set DOWNLOADER_APP_PATH=${options.appPath}`,
      `${quoteWindows(options.electronPath)} ${quoteWindows(options.nativeHostEntryPath)} --native-messaging %*`,
      '',
    ].join('\r\n');
    await fsp.writeFile(launcherPath, content);
    return launcherPath;
  }

  const launcherPath = path.join(options.userDataDirectory, 'native-host.sh');
  const content = [
    '#!/bin/sh',
    `export DOWNLOADER_HOME=${quotePosix(options.userDataDirectory)}`,
    `export DOWNLOADER_ELECTRON_PATH=${quotePosix(options.electronPath)}`,
    `export DOWNLOADER_APP_PATH=${quotePosix(options.appPath)}`,
    `export ELECTRON_RUN_AS_NODE=1`,
    `exec ${quotePosix(options.electronPath)} ${quotePosix(options.nativeHostEntryPath)} --native-messaging "$@"`,
    '',
  ].join('\n');
  await fsp.writeFile(launcherPath, content, { mode: 0o700 });
  await fsp.chmod(launcherPath, 0o700);
  return launcherPath;
}

export async function removeNativeManifest(options: {
  manifestPath?: string;
  platform?: NodeJS.Platform;
  browser?: BrowserTarget;
} = {}): Promise<void> {
  const platform = options.platform || process.platform;
  const browser = options.browser || 'chrome';
  await fsp.rm(options.manifestPath || getNativeManifestPath(platform, browser), { force: true });
  if (platform === 'win32') {
    await execFileAsync('reg.exe', [
      'delete',
      registryKey(browser),
      '/f',
    ]).catch(() => undefined);
  }
}
