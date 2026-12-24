#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shouldSet = args.includes('--set');
const version = args.find((argument) => /^\d+\.\d+\.\d+$/.test(argument));

if (!version) {
  console.error('Usage: node scripts/release-version.mjs [--set|--check] <X.Y.Z>');
  process.exit(1);
}

const packageFiles = [
  'package.json',
  'packages/shared/package.json',
  'apps/desktop/package.json',
  'apps/extension/package.json',
];

const workspaceDirectories = [
  'packages/shared',
  'apps/desktop',
  'apps/extension',
];

async function readJson(relativePath) {
  const absolutePath = path.join(root, relativePath);
  return JSON.parse(await readFile(absolutePath, 'utf8'));
}

async function writeJson(relativePath, value) {
  const absolutePath = path.join(root, relativePath);
  await writeFile(absolutePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const mismatches = [];

for (const relativePath of packageFiles) {
  const pkg = await readJson(relativePath);
  if (shouldSet) {
    pkg.version = version;
    await writeJson(relativePath, pkg);
  } else if (pkg.version !== version) {
    mismatches.push(`${relativePath}: expected ${version}, found ${pkg.version || '<missing>'}`);
  }
}

const lockRelativePath = 'package-lock.json';
const lock = await readJson(lockRelativePath);

if (shouldSet) {
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  for (const directory of workspaceDirectories) {
    if (lock.packages?.[directory]) lock.packages[directory].version = version;
  }
  await writeJson(lockRelativePath, lock);
} else {
  if (lock.version !== version) {
    mismatches.push(`${lockRelativePath} version: expected ${version}, found ${lock.version || '<missing>'}`);
  }
  if (lock.packages?.['']?.version !== version) {
    mismatches.push(`${lockRelativePath} packages[""].version: expected ${version}`);
  }
  for (const directory of workspaceDirectories) {
    if (lock.packages?.[directory]?.version !== version) {
      mismatches.push(`${lockRelativePath} packages["${directory}"].version: expected ${version}`);
    }
  }
}

const manifestRelativePath = 'apps/extension/public/manifest.json';
const manifest = await readJson(manifestRelativePath);

if (shouldSet) {
  manifest.version = version;
  await writeJson(manifestRelativePath, manifest);
} else if (manifest.version !== version) {
  mismatches.push(`${manifestRelativePath}: expected ${version}, found ${manifest.version || '<missing>'}`);
}

if (mismatches.length > 0) {
  console.error('Release version check failed:');
  for (const mismatch of mismatches) console.error(`- ${mismatch}`);
  process.exit(1);
}

console.log(`${shouldSet ? 'Updated release version to' : 'Release version check passed for'} ${version}`);
