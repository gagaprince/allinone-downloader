import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const productName = '当搂德';
const macExecutableName = productName;
const windowsExecutableName = 'DangLouDe';
const candidates = [
  process.env.PACKAGED_APP_PATH,
  path.join(root, 'apps/desktop/release/mac-arm64', `${productName}.app/Contents/MacOS/${macExecutableName}`),
  path.join(root, 'apps/desktop/release/mac-x64', `${productName}.app/Contents/MacOS/${macExecutableName}`),
  path.join(root, 'apps/desktop/release/win-unpacked', `${windowsExecutableName}.exe`),
].filter(Boolean);
const executable = candidates.find((candidate) => fs.existsSync(candidate));
if (!executable) {
  throw new Error('Packaged app not found. Build it first or set PACKAGED_APP_PATH.');
}

const isMac = executable.includes('.app/Contents/MacOS/');
const binDirectory = isMac
  ? path.resolve(path.dirname(executable), '../Resources/bin')
  : path.join(path.dirname(executable), 'resources/bin');

for (const [name, args] of [['yt-dlp', ['--version']], ['ffmpeg', ['-version']]]) {
  const binary = path.join(binDirectory, process.platform === 'win32' ? `${name}.exe` : name);
  await fsp.access(binary, fs.constants.X_OK);
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error(`${name} failed in packaged resources: ${result.stderr}`);
  console.log(`${name}: ${result.stdout.split(/\r?\n/)[0]}`);
}

const testRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-packaged-smoke-'));
const dataDirectory = path.join(testRoot, 'data');
const outputDirectory = path.join(testRoot, 'Downloads');
const fakeHome = path.join(testRoot, 'home');
await fsp.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
await fsp.mkdir(outputDirectory, { recursive: true });
await fsp.mkdir(fakeHome, { recursive: true });
await fsp.writeFile(path.join(dataDirectory, 'settings.json'), JSON.stringify({
  outputDirectory,
  authorizedDirectories: [outputDirectory],
  preferredQuality: 'best',
  maxConcurrentDownloads: 1,
}, null, 2), { mode: 0o600 });

const payload = Buffer.from('packaged-app-smoke-test');
const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
  response.end(payload);
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', reject);
    resolve();
  });
});
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Invalid media server address');
const mediaUrl = `http://127.0.0.1:${address.port}/packaged.mp4`;

const appProcess = spawn(executable, [], {
  env: {
    ...process.env,
    HOME: fakeHome,
    DOWNLOADER_HOME: dataDirectory,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let applicationLog = '';
appProcess.stdout.on('data', (chunk) => { applicationLog = `${applicationLog}${chunk}`.slice(-12_000); });
appProcess.stderr.on('data', (chunk) => { applicationLog = `${applicationLog}${chunk}`.slice(-12_000); });

async function waitForConnection() {
  const connectionPath = path.join(dataDirectory, 'connection.json');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const connection = JSON.parse(await fsp.readFile(connectionPath, 'utf8'));
      if (Number.isInteger(connection.port)) return connection;
    } catch {
      // App is still starting.
    }
    if (appProcess.exitCode !== null) throw new Error(`Packaged app exited early.\n${applicationLog}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for packaged app.\n${applicationLog}`);
}

let appConnection;
try {
  appConnection = await waitForConnection();
  const auth = JSON.parse(await fsp.readFile(path.join(dataDirectory, 'auth.json'), 'utf8'));
  const baseUrl = `http://127.0.0.1:${appConnection.port}`;
  const headers = {
    Authorization: `Bearer ${auth.token}`,
    Origin: 'chrome-extension://gimobkpapdibobcgpmnofhkiampodplg',
    'Content-Type': 'application/json',
  };
  const createResponse = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourcePageUrl: mediaUrl,
      pageTitle: '打包验收中文',
      mediaType: 'mp4',
      preferredQuality: 'best',
      outputDirectory,
    }),
  });
  if (!createResponse.ok) throw new Error(`Task creation failed: ${createResponse.status} ${await createResponse.text()}`);
  const created = await createResponse.json();
  const taskId = created.task.id;

  const deadline = Date.now() + 30_000;
  let task;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/tasks/${taskId}`, { headers });
    if (!response.ok) throw new Error(`Task polling failed: ${response.status}`);
    const body = await response.json();
    task = body.task;
    if (['completed', 'failed', 'canceled'].includes(task.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (task?.status !== 'completed') {
    throw new Error(`Packaged download did not complete: ${task?.status} ${task?.error || ''}`);
  }
  const downloaded = await fsp.readFile(task.filePath);
  if (!downloaded.equals(payload)) throw new Error('Packaged download content mismatch');

  console.log(JSON.stringify({
    result: 'passed',
    app: executable,
    taskId,
    status: task.status,
    bytes: downloaded.length,
    filePath: task.filePath,
    testRoot,
  }, null, 2));
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
  if (appProcess.exitCode === null) {
    appProcess.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => appProcess.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
    if (appProcess.exitCode === null) appProcess.kill('SIGKILL');
  }
}
