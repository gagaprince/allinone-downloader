import { randomBytes, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(directory, 0o700);
  } catch {
    // Windows does not support POSIX permission bits.
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    const content = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(content) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeJsonFileAtomic(filePath: string, value: unknown): Promise<void> {
  await ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  await fsp.writeFile(temporaryPath, content, { mode: 0o600 });
  await fsp.rename(temporaryPath, filePath);
  try {
    await fsp.chmod(filePath, 0o600);
  } catch {
    // Windows uses ACLs instead of POSIX mode bits.
  }
}

interface AuthFile {
  token: string;
}

export class TokenStore {
  private token: string | undefined;

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<string> {
    if (this.token) return this.token;
    const existing = await readJsonFile<AuthFile>(this.filePath);
    if (existing && typeof existing.token === 'string' && /^[a-f0-9]{64}$/.test(existing.token)) {
      this.token = existing.token;
      return this.token;
    }
    this.token = randomBytes(32).toString('hex');
    await writeJsonFileAtomic(this.filePath, { token: this.token } satisfies AuthFile);
    return this.token;
  }

  get value(): string {
    if (!this.token) throw new Error('Authentication token is not initialized');
    return this.token;
  }

  matches(candidate: string | undefined): boolean {
    if (!candidate) return false;
    const expected = Buffer.from(this.value);
    const actual = Buffer.from(candidate);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }
}

export interface ConnectionFile {
  port: number;
  pid: number;
  startedAt: string;
}

export async function writeConnectionFile(filePath: string, port: number): Promise<void> {
  await writeJsonFileAtomic(filePath, {
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  } satisfies ConnectionFile);
}

export async function removeConnectionFile(filePath: string, port: number): Promise<void> {
  const current = await readJsonFile<ConnectionFile>(filePath);
  if (current?.port === port && current.pid === process.pid) {
    await fsp.rm(filePath, { force: true });
  }
}

