import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = path.join(packageRoot, 'dist');

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });
await build({
  entryPoints: {
    background: path.join(packageRoot, 'src/background.ts'),
    popup: path.join(packageRoot, 'src/popup.ts'),
  },
  outdir: outputDirectory,
  bundle: true,
  format: 'iife',
  target: ['chrome120'],
  sourcemap: false,
  minify: false,
  legalComments: 'none',
});
await cp(path.join(packageRoot, 'public'), outputDirectory, { recursive: true });
