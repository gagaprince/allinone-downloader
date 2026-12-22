import { spawn } from 'node:child_process';
import {
  EXTENSION_ORIGIN,
  NativeHostRequest,
  PROTOCOL_VERSION,
} from '@downloader/shared';
import { getAuthFilePath, getConnectionFilePath } from './paths';
import { TokenStore, readJsonFile, type ConnectionFile } from './storage';

const MAX_MESSAGE_BYTES = 1024 * 1024;

function isAllowedOriginArgument(argument: string | undefined): boolean {
  if (!argument) return true;
  return argument.replace(/\/$/, '') === EXTENSION_ORIGIN;
}

async function readConnection(): Promise<ConnectionFile | undefined> {
  return readJsonFile<ConnectionFile>(getConnectionFilePath());
}

async function isDesktopHealthy(connection: ConnectionFile, token: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${connection.port}/api/health`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Native-Client': '1',
      },
      signal: AbortSignal.timeout(750),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function launchDesktop(): void {
  const electronPath = process.env.DOWNLOADER_ELECTRON_PATH || process.execPath;
  const appPath = process.env.DOWNLOADER_APP_PATH;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;

  const child = spawn(electronPath, appPath ? [appPath] : [], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.unref();
}

async function waitForDesktop(token: string): Promise<ConnectionFile | undefined> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const connection = await readConnection();
    if (connection && (await isDesktopHealthy(connection, token))) return connection;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return undefined;
}

async function handleRequest(request: NativeHostRequest): Promise<unknown> {
  if (request?.type !== 'PING' && request?.type !== 'PAIR') {
    return { ok: false, code: 'INTERNAL', message: '未知的本机消息' };
  }
  if (request.protocolVersion && request.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      message: '桌面端与扩展版本不兼容，请更新到最新版本',
    };
  }

  const tokenStore = new TokenStore(getAuthFilePath());
  const token = await tokenStore.initialize();
  let connection = await readConnection();
  if (!connection || !(await isDesktopHealthy(connection, token))) {
    launchDesktop();
    connection = await waitForDesktop(token);
  }

  if (!connection) {
    return {
      ok: false,
      code: 'NOT_RUNNING',
      message: '桌面端未运行，自动唤醒未成功。请手动打开万能下载器后重试。',
    };
  }

  return {
    ok: true,
    protocolVersion: PROTOCOL_VERSION,
    port: connection.port,
    token,
  };
}

function writeMessage(message: unknown): void {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

export async function runNativeHost(originArgument?: string): Promise<void> {
  if (!isAllowedOriginArgument(originArgument)) {
    writeMessage({ ok: false, code: 'INVALID_ORIGIN', message: '扩展身份不受信任' });
    process.exitCode = 1;
    return;
  }

  const chunks: Buffer[] = [];
  let length = -1;

  const finishWithError = (message: string): void => {
    writeMessage({ ok: false, code: 'INTERNAL', message });
    setTimeout(() => process.exit(0), 20);
  };

  process.stdin.on('data', (chunk: Buffer) => {
    try {
      chunks.push(chunk);
      let buffer = Buffer.concat(chunks);
      chunks.length = 0;

      while (buffer.length > 0) {
        if (length < 0) {
          if (buffer.length < 4) break;
          length = buffer.readUInt32LE(0);
          buffer = buffer.subarray(4);
          if (length > MAX_MESSAGE_BYTES) throw new Error('消息过大');
        }
        if (buffer.length < length) break;

        const payload = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        length = -1;
        const request = JSON.parse(payload.toString('utf8')) as NativeHostRequest;
        void handleRequest(request)
          .then(writeMessage)
          .catch((error: unknown) => {
            finishWithError(error instanceof Error ? error.message : '本机桥接失败');
          })
          .finally(() => {
            setTimeout(() => process.exit(0), 30);
          });
      }

      if (buffer.length > 0) chunks.push(buffer);
    } catch (error) {
      finishWithError(error instanceof Error ? error.message : '无法解析本机消息');
    }
  });

  process.stdin.on('end', () => {
    setTimeout(() => process.exit(0), 100);
  });
}

const originArgument = process.argv.find((argument) => argument.startsWith('chrome-extension://'));
if (require.main === module && (process.argv.includes('--native-messaging') || originArgument)) {
  void runNativeHost(originArgument).catch(() => {
    process.exitCode = 1;
  });
}
