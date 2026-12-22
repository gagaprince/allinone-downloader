import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  EXTENSION_ID,
  EXTENSION_ORIGIN,
  PROTOCOL_VERSION,
  TaskEvent,
} from '@downloader/shared';
import { TokenStore } from './storage';
import { TaskManager } from './tasks';

export interface CookieImporter {
  mergeFromContent(content: string): Promise<{ imported: number; total: number }>;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export class LocalApiServer {
  private server: http.Server | undefined;
  private webSocketServer: WebSocketServer | undefined;
  private port = 0;

  constructor(
    private readonly tokens: TokenStore,
    private readonly tasks: TaskManager,
    private readonly cookies?: CookieImporter,
  ) {}

  async start(): Promise<number> {
    this.server = http.createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const status = error instanceof HttpError ? error.status : 500;
        const message = error instanceof HttpError ? error.message : '本机服务处理失败';
        this.sendJson(request, response, status, { error: message });
      });
    });

    this.webSocketServer = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (request, socket, head) => {
      if (!this.isValidHost(request.headers.host) || !this.isValidBrowserOrigin(request)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const protocols = String(request.headers['sec-websocket-protocol'] || '')
        .split(',')
        .map((value) => value.trim());
      if (!protocols.includes(this.tokens.value)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.webSocketServer?.handleUpgrade(request, socket, head, (webSocket) => {
        this.webSocketServer?.emit('connection', webSocket, request);
      });
    });

    this.webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({ type: 'ready', protocolVersion: PROTOCOL_VERSION }));
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('无法获取本机服务端口');
    this.port = address.port;
    return this.port;
  }

  get listeningPort(): number {
    if (!this.port) throw new Error('Local API is not running');
    return this.port;
  }

  broadcast(event: TaskEvent): void {
    if (!this.webSocketServer) return;
    const payload = JSON.stringify(event);
    for (const client of this.webSocketServer.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }

  async stop(): Promise<void> {
    for (const client of this.webSocketServer?.clients || []) client.close(1001, 'Desktop quitting');
    this.webSocketServer?.close();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = undefined;
  }

  private isValidHost(host: string | undefined): boolean {
    return host === `127.0.0.1:${this.port}`;
  }

  private isValidBrowserOrigin(request: http.IncomingMessage): boolean {
    const origin = request.headers.origin;
    const extensionHeader = request.headers['x-extension-id'];
    if (origin !== undefined) return origin === EXTENSION_ORIGIN;
    return extensionHeader === EXTENSION_ID;
  }

  private isAuthorized(request: http.IncomingMessage): boolean {
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    return this.tokens.matches(token);
  }

  private async handleRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.isValidHost(request.headers.host)) {
      throw new HttpError(403, '拒绝访问：无效的本机 Host');
    }

    if (request.method === 'OPTIONS') {
      if (request.headers.origin !== EXTENSION_ORIGIN) {
        throw new HttpError(403, '拒绝访问：扩展来源不受信任');
      }
      response.writeHead(204, {
        ...JSON_HEADERS,
        'Access-Control-Allow-Origin': EXTENSION_ORIGIN,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Extension-Id',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
      response.end();
      return;
    }

    const isNativeHealth =
      request.url === '/api/health' && request.headers['x-native-client'] === '1';
    if (!isNativeHealth && !this.isValidBrowserOrigin(request)) {
      throw new HttpError(403, '拒绝访问：仅允许受信任的 Chrome 扩展');
    }
    if (!this.isAuthorized(request)) {
      throw new HttpError(401, '本机配对令牌无效，请重新连接桌面端');
    }

    const url = new URL(request.url || '/', `http://127.0.0.1:${this.port}`);
    if (request.method === 'GET' && url.pathname === '/api/health') {
      this.sendJson(request, response, 200, { ok: true, protocolVersion: PROTOCOL_VERSION });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/tasks') {
      this.sendJson(request, response, 200, { tasks: this.tasks.list() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/cookies/import') {
      if (!this.cookies) throw new HttpError(503, '当前桌面端不支持浏览器 Cookie 导入');
      const body = await this.readJson(request);
      const content = body && typeof body === 'object' && 'content' in body
        ? (body as { content?: unknown }).content
        : undefined;
      if (typeof content !== 'string' || content.length === 0) {
        throw new HttpError(400, 'Cookie 内容无效');
      }
      try {
        const result = await this.cookies.mergeFromContent(content);
        this.sendJson(request, response, 200, { ...result, cookieConfigured: true });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : '导入 Cookie 失败');
      }
      return;
    }

    const taskMatch = url.pathname.match(/^\/api\/tasks\/([a-f0-9-]+)(\/(pause|resume|cancel|retry))?$/);
    if (taskMatch) {
      const id = taskMatch[1]!;
      const action = taskMatch[3];
      if (request.method === 'GET' && !action) {
        const task = this.tasks.get(id);
        if (!task) throw new HttpError(404, '任务不存在');
        this.sendJson(request, response, 200, { task });
        return;
      }
      if (request.method === 'POST' && action === 'cancel') {
        this.sendJson(request, response, 200, { task: await this.tasks.cancel(id) });
        return;
      }
      if (request.method === 'POST' && action === 'pause') {
        this.sendJson(request, response, 200, { task: await this.tasks.pause(id) });
        return;
      }
      if (request.method === 'POST' && action === 'resume') {
        this.sendJson(request, response, 200, { task: await this.tasks.resume(id) });
        return;
      }
      if (request.method === 'POST' && action === 'retry') {
        this.sendJson(request, response, 200, { task: await this.tasks.retry(id) });
        return;
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/playlist/preview') {
      const body = await this.readJson(request);
      if (!body || typeof body !== 'object') throw new HttpError(400, '播放列表内容无效');
      try {
        const playlist = await this.tasks.previewPlaylist(body as Parameters<TaskManager['previewPlaylist']>[0]);
        this.sendJson(request, response, 200, { playlist });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : '无法解析播放列表');
      }
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/tasks/batch') {
      const body = await this.readJson(request);
      const inputs = body && typeof body === 'object' && Array.isArray((body as { tasks?: unknown }).tasks)
        ? (body as { tasks: Parameters<TaskManager['createMany']>[0] }).tasks
        : undefined;
      if (!inputs) throw new HttpError(400, '批量任务内容无效');
      try {
        const tasks = await this.tasks.createMany(inputs);
        this.sendJson(request, response, 201, { tasks });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : '无法创建批量任务');
      }
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/tasks') {
      const body = await this.readJson(request);
      if (!body || typeof body !== 'object') throw new HttpError(400, '任务内容无效');
      try {
        const task = await this.tasks.create(body as Parameters<TaskManager['create']>[0]);
        this.sendJson(request, response, 201, { task });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : '无法创建任务');
      }
      return;
    }

    throw new HttpError(404, '接口不存在');
  }

  private async readJson(request: http.IncomingMessage): Promise<unknown> {
    const contentType = request.headers['content-type'] || '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, '请求必须使用 application/json');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 262_144) throw new HttpError(413, '请求内容过大');
      chunks.push(buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'JSON 格式无效');
    }
  }

  private sendJson(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    status: number,
    body: unknown,
  ): void {
    const origin = request.headers.origin;
    response.writeHead(status, {
      ...JSON_HEADERS,
      ...(origin === EXTENSION_ORIGIN
        ? { 'Access-Control-Allow-Origin': EXTENSION_ORIGIN, Vary: 'Origin' }
        : {}),
    });
    response.end(JSON.stringify(body));
  }
}
