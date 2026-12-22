import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const extensionId = 'gimobkpapdibobcgpmnofhkiampodplg';
const hostName = 'com.universaldownloader.host';
const home = os.homedir();
const manifestDirectory = process.platform === 'darwin'
  ? path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
  : process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Google/Chrome/NativeMessagingHosts')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'google-chrome/NativeMessagingHosts');
const manifestPath = path.join(manifestDirectory, `${hostName}.json`);
const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));

const child = spawn(manifest.path, [`chrome-extension://${extensionId}/`], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
const request = Buffer.from(JSON.stringify({ type: 'PING', protocolVersion: 1 }));
const header = Buffer.alloc(4);
header.writeUInt32LE(request.length, 0);
child.stdin.write(Buffer.concat([header, request]));
child.stdin.end();

const timeout = setTimeout(() => {
  child.kill();
  console.error('Timed out waiting for native host.');
  process.exitCode = 1;
}, 25_000);

let output = Buffer.alloc(0);
child.stdout.on('data', (chunk) => {
  output = Buffer.concat([output, chunk]);
  if (output.length < 4) return;
  const length = output.readUInt32LE(0);
  if (output.length < length + 4) return;
  clearTimeout(timeout);
  try {
    const response = JSON.parse(output.subarray(4, length + 4).toString('utf8'));
    if (!response.ok || !Number.isInteger(response.port) || !/^[a-f0-9]{64}$/.test(response.token)) {
      throw new Error(response.message || 'Invalid pairing response');
    }
    console.log(`Native messaging handshake passed; desktop port ${response.port}, valid token.`);
    child.kill();
    process.exit(0);
  } catch (error) {
    console.error('Native messaging handshake failed:', error instanceof Error ? error.message : error);
    child.kill();
    process.exit(1);
  }
});

child.on('error', (error) => {
  clearTimeout(timeout);
  console.error('Unable to start native host:', error.message);
  process.exit(1);
});

child.on('close', (code) => {
  clearTimeout(timeout);
  if (code !== 0 && process.exitCode !== 1) {
    console.error(`Native host exited with code ${code}.`);
    process.exitCode = 1;
  }
});
