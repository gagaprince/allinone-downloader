import { createRequire } from 'node:module';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const nativeHostEntry = path.join(root, 'apps/desktop/out/main/native-host.js');
const appPath = path.join(root, 'apps/desktop');
const extensionId = 'gimobkpapdibobcgpmnofhkiampodplg';
const hostName = 'com.universaldownloader.host';
const home = os.homedir();
const userData = process.platform === 'darwin'
  ? path.join(home, 'Library/Application Support/UniversalDownloader')
  : process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'UniversalDownloader')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'UniversalDownloader');
const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData/Local');
const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const browserTargets = [
  {
    name: 'Chrome',
    directory: process.platform === 'darwin'
      ? path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
      : process.platform === 'win32'
        ? path.join(localAppData, 'Google/Chrome/NativeMessagingHosts')
        : path.join(configHome, 'google-chrome/NativeMessagingHosts'),
    registryKey: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`,
  },
  {
    name: 'Edge',
    directory: process.platform === 'darwin'
      ? path.join(home, 'Library/Application Support/Microsoft Edge/NativeMessagingHosts')
      : process.platform === 'win32'
        ? path.join(localAppData, 'Microsoft/Edge/NativeMessagingHosts')
        : path.join(configHome, 'microsoft-edge/NativeMessagingHosts'),
    registryKey: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${hostName}`,
  },
];

await fsp.access(nativeHostEntry);
await fsp.mkdir(userData, { recursive: true, mode: 0o700 });
for (const target of browserTargets) await fsp.mkdir(target.directory, { recursive: true });

let hostExecutable;
if (process.platform === 'win32') {
  hostExecutable = path.join(userData, 'native-host.cmd');
  await fsp.writeFile(hostExecutable, [
    '@echo off',
    'set ELECTRON_RUN_AS_NODE=1',
    `set DOWNLOADER_HOME=${userData}`,
    `set DOWNLOADER_ELECTRON_PATH=${electronPath}`,
    `set DOWNLOADER_APP_PATH=${appPath}`,
    `"${electronPath}" "${nativeHostEntry}" --native-messaging %*`,
    '',
  ].join('\r\n'));
} else {
  hostExecutable = path.join(userData, 'native-host.sh');
  const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  await fsp.writeFile(hostExecutable, [
    '#!/bin/sh',
    `export DOWNLOADER_HOME=${quote(userData)}`,
    `export DOWNLOADER_ELECTRON_PATH=${quote(electronPath)}`,
    `export DOWNLOADER_APP_PATH=${quote(appPath)}`,
    'export ELECTRON_RUN_AS_NODE=1',
    `exec ${quote(electronPath)} ${quote(nativeHostEntry)} --native-messaging "$@"`,
    '',
  ].join('\n'), { mode: 0o700 });
  await fsp.chmod(hostExecutable, 0o700);
}

for (const target of browserTargets) {
  const manifestPath = path.join(target.directory, `${hostName}.json`);
  await fsp.writeFile(manifestPath, `${JSON.stringify({
    name: hostName,
    description: 'Universal Downloader local pairing and task bridge',
    path: hostExecutable,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }, null, 2)}\n`, { mode: 0o600 });

  if (process.platform === 'win32') {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await promisify(execFile)('reg.exe', [
      'add', target.registryKey,
      '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f',
    ]);
  }
  console.log(`${target.name} manifest: ${manifestPath}`);
}

console.log(`Development host launcher: ${hostExecutable}`);
console.log(`Extension ID: ${extensionId}`);
