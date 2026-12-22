import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeStorage } from 'electron';
import { CookieVault } from './cookie-vault';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8').toString('base64')),
    decryptStringAsync: vi.fn(async (value: Buffer) => ({
      shouldReEncrypt: false,
      result: Buffer.from(value.toString('utf8'), 'base64').toString('utf8'),
    })),
  },
}));

const directories: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true })));
});

async function paths(): Promise<{ directory: string; source: string; target: string }> {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloader-vault-'));
  directories.push(directory);
  return {
    directory,
    source: path.join(directory, 'cookies.txt'),
    target: path.join(directory, 'data', 'cookies.enc'),
  };
}

describe('CookieVault', () => {
  it('encrypts imported cookies, restores them and restricts file permissions', async () => {
    const location = await paths();
    const content = '# Netscape HTTP Cookie File\nexample.com\tFALSE\t/\tFALSE\t0\tsession\tsecret\n';
    await fsp.writeFile(location.source, content);
    const vault = new CookieVault(location.target);

    await expect(vault.importFromFile(location.source)).resolves.toBe(1);
    expect(await vault.hasCookies()).toBe(true);
    expect(await fsp.readFile(location.target, 'utf8')).not.toContain('secret');
    if (process.platform !== 'win32') {
      expect((await fsp.stat(location.target)).mode & 0o777).toBe(0o600);
    }
    await expect(vault.read()).resolves.toBe(content);
  });

  it('refuses plaintext fallback when system encryption is unavailable', async () => {
    const location = await paths();
    await fsp.writeFile(location.source, 'example.com\tFALSE\t/\tFALSE\t0\tsession\tsecret\n');
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    const vault = new CookieVault(location.target);

    await expect(vault.importFromFile(location.source)).rejects.toThrow('系统安全存储不可用');
    await expect(fsp.access(location.target)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(vault.read()).resolves.toBeUndefined();
  });

  it('rejects files without Netscape cookie records', async () => {
    const location = await paths();
    await fsp.writeFile(location.source, 'not a cookie file');
    const vault = new CookieVault(location.target);

    await expect(vault.importFromFile(location.source)).rejects.toThrow('没有找到');
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled();
  });

  it('merges current-site cookies without removing other website records', async () => {
    const location = await paths();
    const vault = new CookieVault(location.target);
    const existing = [
      '# Netscape HTTP Cookie File',
      '.example.com\tTRUE\t/\tTRUE\t0\tsession\told-secret',
      'other.example\tFALSE\t/\tFALSE\t0\tother\tkeep-me',
    ].join('\n');
    await fsp.writeFile(location.source, existing);
    await vault.importFromFile(location.source);

    const result = await vault.mergeFromContent([
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t4102444800\tsession\tnew-secret',
      'cdn.example\tFALSE\t/media\tTRUE\t0\tmedia\tnew-media',
    ].join('\n'));

    expect(result).toEqual({ imported: 2, total: 3 });
    const stored = await vault.read();
    expect(stored).toContain('session\tnew-secret');
    expect(stored).not.toContain('session\told-secret');
    expect(stored).toContain('other\tkeep-me');
    expect(stored).toContain('#HttpOnly_.example.com\tTRUE');
    expect(stored).toContain('cdn.example\tFALSE\t/media\tTRUE');
  });
});
