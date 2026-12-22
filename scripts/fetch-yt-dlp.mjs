import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetIndex = process.argv.indexOf('--target');
const requestedTarget = targetIndex >= 0
  ? process.argv[targetIndex + 1]
  : `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const target = requestedTarget?.replace(/^darwin-/, 'mac-').replace(/^win32-/, 'win-');
const platform = target?.split('-')[0];
if (!target || !['mac', 'win'].includes(platform)) {
  throw new Error('Usage: node scripts/fetch-yt-dlp.mjs [--target mac-arm64|win-x64]');
}
const binDirectory = path.join(root, 'resources/bin', target);
const fileName = platform === 'win' ? 'yt-dlp.exe' : 'yt-dlp';
const asset = platform === 'mac'
  ? 'yt-dlp_macos'
  : platform === 'win'
    ? 'yt-dlp.exe'
    : undefined;
if (!asset) throw new Error(`Unsupported target platform: ${target}`);
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
const destination = path.join(binDirectory, fileName);
const temporary = `${destination}.download`;

await fsp.mkdir(binDirectory, { recursive: true });
console.log(`Downloading yt-dlp from ${url}`);

const curl = spawn('curl', ['-fL', '--retry', '2', '--connect-timeout', '15', '-o', temporary, url], {
  stdio: 'inherit',
});
const code = await new Promise((resolve, reject) => {
  curl.on('error', reject);
  curl.on('close', resolve);
});
if (code !== 0) throw new Error(`yt-dlp download failed with exit code ${code}`);
await fsp.rename(temporary, destination);
if (platform !== 'win') await fsp.chmod(destination, 0o755);

const version = spawn(destination, ['--version'], { stdio: ['ignore', 'pipe', 'inherit'] });
let output = '';
version.stdout.on('data', (chunk) => { output += chunk.toString(); });
const versionCode = await new Promise((resolve) => version.on('close', resolve));
if (versionCode !== 0) throw new Error('Downloaded yt-dlp could not start');
console.log(`yt-dlp ${output.trim()} ready at ${destination}`);
