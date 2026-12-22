import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadTask, TaskStatus } from '@downloader/shared';
import { SettingsStore } from './settings';
import { TaskManager } from './tasks';

const directories: string[] = [];
const servers: http.Server[] = [];
const managers: TaskManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid task test server');
  return `http://127.0.0.1:${address.port}`;
}

async function createManager(): Promise<{
  manager: TaskManager;
  settings: SettingsStore;
  root: string;
  outputDirectory: string;
  tasksFilePath: string;
}> {
  return createManagerWithOptions();
}

async function createManagerWithOptions(options: {
  cookieContent?: string;
  onUpdate?: (task: DownloadTask) => void;
} = {}): Promise<{
  manager: TaskManager;
  settings: SettingsStore;
  root: string;
  outputDirectory: string;
  tasksFilePath: string;
}> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-tasks-'));
  directories.push(root);
  const outputDirectory = path.join(root, 'Downloads');
  const settings = new SettingsStore(path.join(root, 'settings.json'), outputDirectory);
  await settings.initialize();
  const tasksFilePath = path.join(root, 'tasks.json');
  const manager = new TaskManager(
    tasksFilePath,
    settings,
    options.onUpdate || (() => undefined),
    options.cookieContent === undefined
      ? undefined
      : { read: async () => options.cookieContent },
  );
  await manager.initialize();
  managers.push(manager);
  return { manager, settings, root, outputDirectory, tasksFilePath };
}

async function waitForStatus(
  manager: TaskManager,
  taskId: string,
  statuses: TaskStatus[],
  timeoutMs = 15_000,
): Promise<DownloadTask> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = manager.get(taskId);
    if (task && statuses.includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const current = manager.get(taskId);
  throw new Error(`Timed out waiting for ${statuses.join('/')}; current status: ${current?.status} ${current?.error || ''}`);
}

describe('desktop task queue', () => {
  it('validates a whole batch before inserting and creates multiple queued tasks', async () => {
    const payload = Buffer.from('batch-mp4-payload');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const { manager, outputDirectory } = await createManager();
    const input = {
      sourcePageUrl: `${base}/batch.mp4`,
      pageTitle: '批量测试',
      mediaType: 'mp4' as const,
    };

    await expect(manager.createMany([
      input,
      { ...input, sourcePageUrl: 'file:///tmp/forbidden.mp4' },
    ])).rejects.toThrow('HTTP(S)');
    expect(manager.list()).toHaveLength(0);

    const created = await manager.createMany([input, { ...input, pageTitle: '批量测试 2' }]);
    expect(created).toHaveLength(2);
    expect(manager.list()).toHaveLength(2);
    for (const task of created) {
      await waitForStatus(manager, task.id, ['completed']);
    }
    expect((await fsp.readdir(outputDirectory)).filter((file) => file.endsWith('.mp4'))).toHaveLength(2);
    expect(await manager.clearCompleted()).toEqual([]);
    expect((await fsp.readdir(outputDirectory)).filter((file) => file.endsWith('.mp4'))).toHaveLength(2);
  });

  it('sanitizes Chinese file names and avoids overwriting duplicates', async () => {
    const payload = Buffer.from('task-manager-mp4-payload');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const { manager, outputDirectory } = await createManager();
    const input = {
      sourcePageUrl: `${base}/movie.mp4`,
      pageTitle: '我的视频：完整版/第一集',
      mediaType: 'mp4' as const,
    };

    const first = await manager.create(input);
    const second = await manager.create(input);
    await waitForStatus(manager, first.id, ['completed']);
    await waitForStatus(manager, second.id, ['completed']);

    const files = (await fsp.readdir(outputDirectory)).filter((file) => file.endsWith('.mp4')).sort();
    expect(files).toEqual(['我的视频 完整版 第一集 (2).mp4', '我的视频 完整版 第一集.mp4']);
    expect(await fsp.readFile(path.join(outputDirectory, files[0]!))).toEqual(payload);
  });

  it('cancels an active download without leaving a final media file', async () => {
    const chunk = Buffer.alloc(64 * 1024, 7);
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 64 * 1024 * 1024 });
      const timer = setInterval(() => {
        if (response.destroyed) {
          clearInterval(timer);
          return;
        }
        response.write(chunk);
      }, 20);
      response.on('close', () => clearInterval(timer));
    });
    const { manager, outputDirectory } = await createManager();
    const task = await manager.create({
      sourcePageUrl: `${base}/slow.mp4`,
      pageTitle: '取消测试',
      mediaType: 'mp4',
    });
    await waitForStatus(manager, task.id, ['downloading']);
    await expect(manager.deleteTasks([task.id], true)).rejects.toThrow('请先取消');
    await manager.cancel(task.id);
    const canceled = await waitForStatus(manager, task.id, ['canceled']);

    expect(canceled.filePath).toBeUndefined();
    expect(await fsp.readdir(outputDirectory)).toEqual([]);
  });

  it('retries a failed download and completes after the source recovers', async () => {
    const payload = Buffer.from('recovered-mp4');
    let healthy = false;
    const base = await startServer((_request, response) => {
      if (!healthy) {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const { manager } = await createManager();
    const task = await manager.create({
      sourcePageUrl: `${base}/retry.mp4`,
      pageTitle: '重试测试',
      mediaType: 'mp4',
    });
    const failed = await waitForStatus(manager, task.id, ['failed']);
    expect(failed.error).toContain('HTTP 500');

    healthy = true;
    await manager.retry(task.id);
    const completed = await waitForStatus(manager, task.id, ['completed']);
    expect(completed.progress.downloadedBytes).toBe(payload.length);
    expect(completed.filePath).toBeTruthy();
    expect(await fsp.readFile(completed.filePath!)).toEqual(payload);
  });

  it('pauses an active MP4 download and resumes it with a byte range', async () => {
    const payload = Buffer.alloc(4 * 1024 * 1024, 17);
    const rangeRequests: string[] = [];
    const base = await startServer((request, response) => {
      const range = request.headers.range;
      const match = range?.match(/^bytes=(\d+)-$/);
      const start = match ? Number(match[1]) : 0;
      if (start >= payload.length) {
        response.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end();
        return;
      }
      if (match) rangeRequests.push(range!);
      response.writeHead(match ? 206 : 200, {
        'Content-Type': 'video/mp4',
        'Content-Length': payload.length - start,
        ...(match ? { 'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}),
      });
      let offset = start;
      const timer = setInterval(() => {
        if (response.destroyed) {
          clearInterval(timer);
          return;
        }
        const end = Math.min(offset + 16 * 1024, payload.length);
        response.write(payload.subarray(offset, end));
        offset = end;
        if (offset >= payload.length) {
          clearInterval(timer);
          response.end();
        }
      }, 10);
      response.on('close', () => clearInterval(timer));
    });
    const { manager, outputDirectory } = await createManager();
    const task = await manager.create({
      sourcePageUrl: `${base}/pause-resume.mp4`,
      pageTitle: '暂停续传测试',
      mediaType: 'mp4',
    });

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(manager.get(task.id)?.progress.downloadedBytes)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(manager.get(task.id)?.progress.downloadedBytes).toBeGreaterThan(0);
    await manager.pause(task.id);
    const paused = await waitForStatus(manager, task.id, ['paused']);
    const partialPath = path.join(outputDirectory, '.downloader', task.id, 'download.part');
    const partialSize = (await fsp.stat(partialPath)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(payload.length);

    await manager.resume(task.id);
    const completed = await waitForStatus(manager, task.id, ['completed'], 20_000);
    expect(rangeRequests.length).toBeGreaterThan(0);
    expect(completed.filePath).toBeTruthy();
    expect(await fsp.readFile(completed.filePath!)).toEqual(payload);
    expect(paused.filePath).toBeUndefined();
  }, 30_000);

  it('uses imported cookies per request and never returns sensitive headers', async () => {
    const payload = Buffer.from('cookie-mp4');
    const seenCookies: Array<string | undefined> = [];
    const base = await startServer((request, response) => {
      seenCookies.push(request.headers.cookie);
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const updates: DownloadTask[] = [];
    const { manager, tasksFilePath } = await createManagerWithOptions({
      cookieContent: `# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tglobal\timported\n`,
      onUpdate: (task) => updates.push(task),
    });
    const created = await manager.create({
      sourcePageUrl: `${base}/watch`,
      mediaUrl: `${base}/cookie.mp4?signature=secret`,
      pageTitle: 'Cookie 测试',
      mediaType: 'mp4',
      requestHeaders: {
        cookie: 'session=request',
        authorization: 'Bearer request-secret',
        referer: `${base}/watch`,
      },
    });

    expect(created.requestHeaders).toEqual({});
    expect(manager.get(created.id)?.requestHeaders).toEqual({});
    expect(manager.list()[0]?.requestHeaders).toEqual({});

    const completed = await waitForStatus(manager, created.id, ['completed']);
    expect(completed.filePath).toBeTruthy();
    expect(seenCookies).toContain('session=request');
    expect(seenCookies).not.toContain('global=imported');
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((task) => Object.keys(task.requestHeaders).length === 0)).toBe(true);

    const persisted = JSON.parse(await fsp.readFile(tasksFilePath, 'utf8')) as { tasks: DownloadTask[] };
    expect(persisted.tasks[0]?.requestHeaders.cookie).toBeUndefined();
    expect(persisted.tasks[0]?.requestHeaders.authorization).toBeUndefined();
    expect(persisted.tasks[0]?.requestHeaders.referer).toBe(`${base}/watch`);
  });

  it('uses an imported cookie when the task has no request cookie', async () => {
    const payload = Buffer.from('global-cookie-mp4');
    const seenCookies: Array<string | undefined> = [];
    const base = await startServer((request, response) => {
      seenCookies.push(request.headers.cookie);
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const { manager } = await createManagerWithOptions({
      cookieContent: `# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tglobal\timported\n`,
    });
    const task = await manager.create({
      sourcePageUrl: `${base}/cookie.mp4`,
      pageTitle: '全局 Cookie 测试',
      mediaType: 'mp4',
    });

    await waitForStatus(manager, task.id, ['completed']);
    expect(seenCookies.some((value) => value === 'global=imported')).toBe(true);
  });

  it('marks tasks interrupted by application exit and allows retry after restart', async () => {
    const payload = Buffer.from('restart-mp4');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const firstEnvironment = await createManager();
    const task = await firstEnvironment.manager.create({
      sourcePageUrl: `${base}/restart.mp4`,
      pageTitle: '重启恢复测试',
      mediaType: 'mp4',
    });
    await waitForStatus(firstEnvironment.manager, task.id, ['completed']);
    await firstEnvironment.manager.shutdown();

    const stored = JSON.parse(await fsp.readFile(firstEnvironment.tasksFilePath, 'utf8')) as {
      tasks: DownloadTask[];
    };
    stored.tasks[0]!.status = 'downloading';
    stored.tasks[0]!.requestHeaders = {
      cookie: 'old-secret',
      authorization: 'old-authorization',
      referer: `${base}/restart`,
    };
    await fsp.writeFile(firstEnvironment.tasksFilePath, JSON.stringify(stored));

    const recovered = new TaskManager(
      firstEnvironment.tasksFilePath,
      firstEnvironment.settings,
      () => undefined,
    );
    await recovered.initialize();
    managers.push(recovered);
    const interrupted = recovered.get(task.id);
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.error).toContain('上次退出时任务中断');
    const sanitized = JSON.parse(await fsp.readFile(firstEnvironment.tasksFilePath, 'utf8')) as {
      tasks: DownloadTask[];
    };
    expect(sanitized.tasks[0]?.requestHeaders.cookie).toBeUndefined();
    expect(sanitized.tasks[0]?.requestHeaders.authorization).toBeUndefined();

    await recovered.retry(task.id);
    const completed = await waitForStatus(recovered, task.id, ['completed']);
    expect(completed.filePath).toBeTruthy();
  });

  it('deletes single and batch task records with the requested file retention policy', async () => {
    const payload = Buffer.from('delete-tasks-mp4');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const { manager } = await createManager();
    const created = await manager.createMany(Array.from({ length: 4 }, (_, index) => ({
      sourcePageUrl: `${base}/delete-${index}.mp4`,
      pageTitle: `删除测试 ${index}`,
      mediaType: 'mp4' as const,
    })));
    const completed: DownloadTask[] = [];
    for (const task of created) {
      completed.push(await waitForStatus(manager, task.id, ['completed']));
    }

    const afterRecordOnlyDelete = await manager.deleteTasks([created[0]!.id], false);
    expect(afterRecordOnlyDelete.map((task) => task.id)).not.toContain(created[0]!.id);
    await expect(fsp.access(completed[0]!.filePath!)).resolves.toBeUndefined();

    const afterBatchFileDelete = await manager.deleteTasks(
      [created[1]!.id, created[2]!.id],
      true,
    );
    expect(afterBatchFileDelete.map((task) => task.id)).toEqual([created[3]!.id]);
    await expect(fsp.access(completed[1]!.filePath!)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(completed[2]!.filePath!)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(completed[3]!.filePath!)).resolves.toBeUndefined();
  });

  it('cleans temporary files when deleting a failed task with files enabled', async () => {
    const base = await startServer((_request, response) => {
      response.writeHead(404).end();
    });
    const { manager, outputDirectory } = await createManager();
    const task = await manager.create({
      sourcePageUrl: `${base}/missing.mp4`,
      pageTitle: '失败任务删除测试',
      mediaType: 'mp4',
    });
    await waitForStatus(manager, task.id, ['failed']);
    const workDirectory = path.join(outputDirectory, '.downloader', task.id);
    await fsp.mkdir(workDirectory, { recursive: true });
    await fsp.writeFile(path.join(workDirectory, 'leftover.part'), 'partial');

    expect(await manager.deleteTasks([task.id], true)).toEqual([]);
    await expect(fsp.access(workDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(manager.get(task.id)).toBeUndefined();
  });

  it('explains when an HLS key is protected by a separate authorization flow', async () => {
    const base = await startServer((request, response) => {
      if (request.url === '/index.m3u8') {
        response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        response.end([
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:4',
          '#EXT-X-KEY:MEATHOD=AES-128,URI="/key"',
          '#EXTINF:4,',
          '/segment.ts',
          '#EXT-X-ENDLIST',
        ].join('\n'));
        return;
      }
      if (request.url === '/key') {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(Buffer.from('encrypted-segment'));
    });
    const { manager } = await createManager();
    const task = await manager.create({
      sourcePageUrl: `${base}/play`,
      mediaUrl: `${base}/index.m3u8`,
      pageTitle: '私有授权 HLS 测试',
      mediaType: 'hls',
    });

    const failed = await waitForStatus(manager, task.id, ['failed']);
    expect(failed.error).toContain('私有授权');
    expect(failed.progress.downloadedBytes).toBe(0);
  });

  it('does not delete a media file outside the task output directory', async () => {
    const payload = Buffer.from('outside-file-must-remain');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const environment = await createManager();
    const task = await environment.manager.create({
      sourcePageUrl: `${base}/outside-check.mp4`,
      pageTitle: '目录安全测试',
      mediaType: 'mp4',
    });
    await waitForStatus(environment.manager, task.id, ['completed']);
    await environment.manager.shutdown();

    const outsideFile = path.join(environment.root, 'outside.mp4');
    await fsp.writeFile(outsideFile, payload);
    const stored = JSON.parse(await fsp.readFile(environment.tasksFilePath, 'utf8')) as {
      tasks: DownloadTask[];
    };
    stored.tasks[0]!.filePath = outsideFile;
    await fsp.writeFile(environment.tasksFilePath, JSON.stringify(stored));
    await environment.manager.initialize();

    await expect(environment.manager.deleteTasks([task.id], true)).rejects.toThrow('不在当前保存目录');
    await expect(fsp.readFile(outsideFile)).resolves.toEqual(payload);
    expect(environment.manager.get(task.id)).toBeDefined();

    await environment.manager.deleteTasks([task.id], false);
    await expect(fsp.readFile(outsideFile)).resolves.toEqual(payload);
  });

  it('moves completed files in bulk and updates their task locations', async () => {
    const payload = Buffer.from('bulk-move-mp4-content');
    const base = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const environment = await createManager();
    const created = await environment.manager.createMany([
      {
        sourcePageUrl: `${base}/move-a.mp4`,
        pageTitle: '批量移动 A',
        mediaType: 'mp4' as const,
      },
      {
        sourcePageUrl: `${base}/move-b.mp4`,
        pageTitle: '批量移动 B',
        mediaType: 'mp4' as const,
      },
    ]);
    const completed: DownloadTask[] = [];
    for (const task of created) {
      completed.push(await waitForStatus(environment.manager, task.id, ['completed']));
    }

    const destination = path.join(environment.root, 'Moved Videos');
    environment.settings.authorizeDirectory(destination);
    const result = await environment.manager.moveCompletedFiles(
      completed.map((task) => task.id),
      destination,
    );

    expect(result.movedCount).toBe(2);
    expect(result.failures).toEqual([]);
    for (const original of completed) {
      const moved = result.tasks.find((task) => task.id === original.id)!;
      expect(moved.outputDirectory).toBe(destination);
      expect(path.dirname(moved.filePath!)).toBe(destination);
      await expect(fsp.access(original.filePath!)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsp.readFile(moved.filePath!)).resolves.toEqual(payload);
    }

    const persisted = JSON.parse(await fsp.readFile(environment.tasksFilePath, 'utf8')) as {
      tasks: DownloadTask[];
    };
    expect(persisted.tasks.every((task) => task.outputDirectory === destination)).toBe(true);
  });

  it('rejects unsafe or incomplete bulk moves before moving any selected file', async () => {
    const payload = Buffer.from('valid-file-stays-in-place');
    const base = await startServer((request, response) => {
      if (request.url === '/missing.mp4') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      response.end(payload);
    });
    const environment = await createManager();
    const valid = await environment.manager.create({
      sourcePageUrl: `${base}/valid.mp4`,
      pageTitle: '可移动文件',
      mediaType: 'mp4',
    });
    const failed = await environment.manager.create({
      sourcePageUrl: `${base}/missing.mp4`,
      pageTitle: '未完成任务',
      mediaType: 'mp4',
    });
    const completed = await waitForStatus(environment.manager, valid.id, ['completed']);
    await waitForStatus(environment.manager, failed.id, ['failed']);

    const destination = path.join(environment.root, 'Unauthorized Move');
    await expect(environment.manager.moveCompletedFiles([valid.id], destination))
      .rejects.toThrow('尚未授权');
    await expect(fsp.access(completed.filePath!)).resolves.toBeUndefined();

    environment.settings.authorizeDirectory(destination);
    await expect(environment.manager.moveCompletedFiles([failed.id, valid.id], destination))
      .rejects.toThrow('没有可移动的已完成文件');
    await expect(fsp.access(completed.filePath!)).resolves.toBeUndefined();
    await expect(fsp.access(destination)).rejects.toMatchObject({ code: 'ENOENT' });

    await fsp.rm(completed.filePath!);
    await expect(environment.manager.moveCompletedFiles([valid.id], destination))
      .rejects.toThrow('文件不存在或已被移走');
    await expect(fsp.access(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
