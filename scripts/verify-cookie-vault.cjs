const { app } = require('electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

const temporaryModule = path.join(os.tmpdir(), `downloader-cookie-vault-${process.pid}.cjs`);
esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../apps/desktop/src/main/cookie-vault.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  outfile: temporaryModule,
});
const { CookieVault } = require(temporaryModule);

app.whenReady().then(async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'downloader-real-vault-'));
  try {
    const source = path.join(directory, 'cookies.txt');
    const target = path.join(directory, 'private', 'cookies.enc');
    const marker = `verification-${Date.now()}-secret`;
    const content = `# Netscape HTTP Cookie File\nexample.com\tFALSE\t/\tTRUE\t0\tsession\t${marker}\n`;
    await fs.writeFile(source, content, { mode: 0o600 });

    const vault = new CookieVault(target);
    const count = await vault.importFromFile(source);
    const restored = await vault.read();
    const encrypted = await fs.readFile(target);
    if (count !== 1 || restored !== content) throw new Error('Cookie vault round-trip mismatch');
    if (encrypted.includes(Buffer.from(marker))) throw new Error('Cookie file contains plaintext secrets');
    if (process.platform !== 'win32') {
      const mode = (await fs.stat(target)).mode & 0o777;
      if (mode !== 0o600) throw new Error(`Unexpected cookie file mode: ${mode.toString(8)}`);
    }
    console.log(JSON.stringify({ result: 'passed', encryption: 'safeStorage', count }));
    app.exit(0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(temporaryModule, { force: true });
  }
}).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  app.exit(1);
});
