import { createRequire } from 'node:module';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetIndex = process.argv.indexOf('--target');
const requestedTarget = targetIndex >= 0
  ? process.argv[targetIndex + 1]
  : `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const target = requestedTarget?.replace(/^darwin-/, 'mac-').replace(/^win32-/, 'win-');
const hostTarget = `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const sourceIndex = process.argv.indexOf('--source');
const explicitSource = sourceIndex >= 0 ? process.argv[sourceIndex + 1] : process.env.FFMPEG_SOURCE;
const source = explicitSource || (target === hostTarget ? require('ffmpeg-static') : undefined);
if (!target || !/^(mac|win)-[a-z0-9]+$/.test(target)) {
  throw new Error('Usage: node scripts/copy-ffmpeg.mjs [--target mac-arm64|win-x64] [--source /path/to/ffmpeg]');
}
if (!source) {
  throw new Error(`No FFmpeg source for ${target}. Pass --source /path/to/${target} ffmpeg or set FFMPEG_SOURCE.`);
}
const fileName = target.startsWith('win-') ? 'ffmpeg.exe' : 'ffmpeg';
const destination = path.join(root, 'resources/bin', target, fileName);
await fsp.mkdir(path.dirname(destination), { recursive: true });
await fsp.copyFile(source, destination);
if (!target.startsWith('win-')) await fsp.chmod(destination, 0o755);
console.log(`FFmpeg copied to ${destination}`);
