import fsp from 'node:fs/promises';
import path from 'node:path';
import { getUserDataDirectory } from './paths';
import { removeNativeManifest } from './native-manifest';

const LOCAL_DATA_FILES = [
  'auth.json',
  'connection.json',
  'cookies.enc',
  'settings.json',
  'tasks.json',
  'native-host.cmd',
  'native-host.sh',
];

export async function cleanupLocalData(options: {
  confirmed?: boolean;
  userDataDirectory?: string;
  manifestPath?: string;
  edgeManifestPath?: string;
  platform?: NodeJS.Platform;
} = {}): Promise<void> {
  if (!options.confirmed) {
    throw new Error('请使用 --cleanup-local-data --confirm-cleanup 确认清理');
  }
  const directory = options.userDataDirectory || getUserDataDirectory();
  for (const browser of ['chrome', 'edge'] as const) {
    await removeNativeManifest({
      manifestPath: browser === 'chrome' ? options.manifestPath : options.edgeManifestPath,
      platform: options.platform,
      browser,
    });
  }

  for (const fileName of LOCAL_DATA_FILES) {
    await fsp.rm(path.join(directory, fileName), { force: true }).catch(() => undefined);
  }
  await fsp.rm(path.join(directory, 'bin'), { recursive: true, force: true }).catch(() => undefined);
}
