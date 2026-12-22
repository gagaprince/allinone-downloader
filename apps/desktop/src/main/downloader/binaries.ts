import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getUpdatedYtDlpPath } from '../paths';

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function executableName(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

export function findBundledBinary(name: 'yt-dlp' | 'ffmpeg'): string | undefined {
  const fileName = executableName(name);
  const builderPlatform = process.platform === 'darwin'
    ? 'mac'
    : process.platform === 'win32'
      ? 'win'
      : process.platform;
  const targetDirectory = `${builderPlatform}-${process.arch}`;
  const nodeTargetDirectory = `${process.platform}-${process.arch}`;
  const candidates = [
    process.env[`DOWNLOADER_${name.toUpperCase().replace('-', '_')}_PATH`],
    process.env.DOWNLOADER_BIN_DIR ? path.join(process.env.DOWNLOADER_BIN_DIR, fileName) : undefined,
    name === 'yt-dlp' ? getUpdatedYtDlpPath() : undefined,
    process.resourcesPath ? path.join(process.resourcesPath, 'bin', fileName) : undefined,
    path.resolve(__dirname, '../../../../resources/bin', targetDirectory, fileName),
    path.resolve(__dirname, '../../resources/bin', targetDirectory, fileName),
    path.resolve(process.cwd(), 'resources/bin', targetDirectory, fileName),
    path.resolve(process.cwd(), '../../resources/bin', targetDirectory, fileName),
    path.resolve(__dirname, '../../../../resources/bin', nodeTargetDirectory, fileName),
    path.resolve(__dirname, '../../resources/bin', nodeTargetDirectory, fileName),
    path.resolve(process.cwd(), 'resources/bin', nodeTargetDirectory, fileName),
    path.resolve(process.cwd(), '../../resources/bin', nodeTargetDirectory, fileName),
    path.resolve(__dirname, '../../../../resources/bin', fileName),
    path.resolve(__dirname, '../../resources/bin', fileName),
    path.resolve(process.cwd(), 'resources/bin', fileName),
    path.resolve(process.cwd(), '../../resources/bin', fileName),
  ].filter((item): item is string => Boolean(item));

  return candidates.find(isFile);
}

export function findFfmpeg(): string | undefined {
  const bundled = findBundledBinary('ffmpeg');
  if (bundled) return bundled;
  try {
    const require = createRequire(path.resolve(process.cwd(), 'package.json'));
    const staticPath = require('ffmpeg-static') as string | null;
    if (staticPath && isFile(staticPath)) return staticPath;
  } catch {
    // ffmpeg-static is a development fallback.
  }
  return undefined;
}

export function findYtDlp(): string | undefined {
  return findBundledBinary('yt-dlp');
}
