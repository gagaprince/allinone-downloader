import { safeStorage } from 'electron';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDirectory } from './storage';
import {
  countNetscapeCookies,
  parseNetscapeCookies,
  serializeNetscapeCookies,
  type NetscapeCookie,
} from './downloader/cookie-utils';

export class CookieVault {
  constructor(
    private readonly filePath: string,
    private readonly onChange?: () => void,
  ) {}

  async importFromFile(sourcePath: string): Promise<number> {
    const content = await fsp.readFile(sourcePath, 'utf8');
    const count = countNetscapeCookies(content);
    if (count === 0) throw new Error('Cookie 文件中没有找到有效的 Netscape Cookies 记录');
    await this.writeContent(content);
    return count;
  }

  async mergeFromContent(content: string): Promise<{ imported: number; total: number }> {
    const incoming = parseNetscapeCookies(content);
    if (incoming.length === 0) throw new Error('当前网站没有可导入的有效 Cookie');

    const existingContent = await this.read();
    const merged = new Map<string, NetscapeCookie>();
    for (const cookie of existingContent ? parseNetscapeCookies(existingContent) : []) {
      merged.set(cookieIdentity(cookie), cookie);
    }
    for (const cookie of incoming) {
      merged.set(cookieIdentity(cookie), cookie);
    }

    await this.writeContent(serializeNetscapeCookies([...merged.values()]));
    return { imported: incoming.length, total: merged.size };
  }

  private async writeContent(content: string): Promise<void> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('当前系统安全存储不可用，无法加密保存 Cookie');
    }

    const encrypted = await safeStorage.encryptStringAsync(content);
    await ensurePrivateDirectory(path.dirname(this.filePath));
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(temporaryPath, encrypted, { mode: 0o600 });
      await fsp.rename(temporaryPath, this.filePath);
      await fsp.chmod(this.filePath, 0o600).catch(() => undefined);
    } finally {
      await fsp.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    this.onChange?.();
  }

  async read(): Promise<string | undefined> {
    let encrypted: Buffer;
    try {
      encrypted = await fsp.readFile(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('系统安全存储当前不可用，无法读取已导入的 Cookie');
    }
    let decrypted;
    try {
      decrypted = await safeStorage.decryptStringAsync(encrypted);
    } catch {
      throw new Error('无法解密 Cookie，系统钥匙串可能已变化，请重新导入');
    }
    if (decrypted.shouldReEncrypt) {
      const reEncrypted = await safeStorage.encryptStringAsync(decrypted.result);
      await fsp.writeFile(this.filePath, reEncrypted, { mode: 0o600 });
      await fsp.chmod(this.filePath, 0o600).catch(() => undefined);
    }
    return decrypted.result;
  }

  async hasCookies(): Promise<boolean> {
    try {
      return (await fsp.stat(this.filePath)).isFile();
    } catch {
      return false;
    }
  }
}

function cookieIdentity(cookie: NetscapeCookie): string {
  return [
    cookie.includeSubdomains ? 'domain' : 'host',
    cookie.domain,
    cookie.path,
    cookie.name,
  ].join('\n');
}
