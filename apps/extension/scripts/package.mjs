import { execFileSync } from 'node:child_process';
import { access, mkdir, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDirectory = path.join(packageRoot, 'dist');
const manifestPath = path.join(distDirectory, 'manifest.json');

try {
  await access(manifestPath);
} catch {
  console.error('Extension build is missing. Run npm run build --workspace @downloader/extension first.');
  process.exit(1);
}

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const version = manifest.version;
const releaseDirectory = path.join(packageRoot, 'release');
const zipPath = path.join(releaseDirectory, `universal-downloader-extension-v${version}.zip`);

await mkdir(releaseDirectory, { recursive: true });
await rm(zipPath, { force: true });

if (process.platform === 'win32') {
  const escapedDist = distDirectory.replaceAll("'", "''");
  const escapedZip = zipPath.replaceAll("'", "''");
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${escapedDist}\\*' -DestinationPath '${escapedZip}' -Force`,
  ], { stdio: 'inherit' });
} else {
  execFileSync('zip', ['-r', zipPath, '.'], { cwd: distDirectory, stdio: 'inherit' });
}

console.log(`Extension package created: ${zipPath}`);
