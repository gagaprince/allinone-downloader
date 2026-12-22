import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXTENSION_ORIGIN } from '@downloader/shared';
import { TokenStore } from './storage';
import { LocalApiServer } from './server';
import type { TaskManager } from './tasks';

const directories: string[] = [];
const servers: LocalApiServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

describe('local API security', () => {
  it('rejects foreign origins, missing tokens and invalid Host headers', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-server-'));
    directories.push(directory);
    const tokens = new TokenStore(path.join(directory, 'auth.json'));
    const token = await tokens.initialize();
    const taskManager = {
      list: () => [],
      get: () => undefined,
    } as unknown as TaskManager;
    let importedContent: string | undefined;
    const server = new LocalApiServer(tokens, taskManager, {
      mergeFromContent: async (content) => {
        importedContent = content;
        return { imported: 1, total: 1 };
      },
    });
    servers.push(server);
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Native-Client': '1' },
    });
    expect(health.status).toBe(200);

    const foreignOrigin = await fetch(`${base}/api/tasks`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
        'X-Extension-Id': 'gimobkpapdibobcgpmnofhkiampodplg',
      },
    });
    expect(foreignOrigin.status).toBe(403);

    const missingToken = await fetch(`${base}/api/tasks`, {
      headers: { Origin: EXTENSION_ORIGIN },
    });
    expect(missingToken.status).toBe(401);

    const valid = await fetch(`${base}/api/tasks`, {
      headers: { Authorization: `Bearer ${token}`, Origin: EXTENSION_ORIGIN },
    });
    expect(valid.status).toBe(200);

    const cookieImport = await fetch(`${base}/api/cookies/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: 'example.com\tFALSE\t/\tFALSE\t0\tsession\tsecret' }),
    });
    expect(cookieImport.status).toBe(200);
    await expect(cookieImport.json()).resolves.toMatchObject({ imported: 1, total: 1 });
    expect(importedContent).toContain('session\tsecret');

    const invalidCookieImport = await fetch(`${base}/api/cookies/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: '' }),
    });
    expect(invalidCookieImport.status).toBe(400);

    const invalidHostStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/tasks',
        method: 'GET',
        headers: { Host: 'localhost', Authorization: `Bearer ${token}`, Origin: EXTENSION_ORIGIN },
      }, (response) => {
        response.resume();
        resolve(response.statusCode || 0);
      });
      request.on('error', reject);
      request.end();
    });
    expect(invalidHostStatus).toBe(403);
  });
});
