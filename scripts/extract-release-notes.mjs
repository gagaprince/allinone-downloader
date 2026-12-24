#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requestedVersion = process.argv[2]?.replace(/^v/, '');

if (!/^\d+\.\d+\.\d+$/.test(requestedVersion || '')) {
  console.error('Usage: node scripts/extract-release-notes.mjs <X.Y.Z>');
  process.exit(1);
}

const changelogPath = path.join(root, 'CHANGELOG.md');
const changelog = await readFile(changelogPath, 'utf8');
const escapedVersion = requestedVersion.replace(/\./g, '\\.');
const headingPattern = new RegExp(`^##\\s+\\[?v?${escapedVersion}\\]?(?:\\s+-\\s+.*)?$`, 'm');
const headingMatch = headingPattern.exec(changelog);

if (!headingMatch) {
  console.error(`CHANGELOG.md is missing a section for ${requestedVersion}.`);
  process.exit(1);
}

const afterHeading = changelog.slice(headingMatch.index + headingMatch[0].length);
const nextHeadingMatch = /^##\s+/m.exec(afterHeading);
const notes = (nextHeadingMatch ? afterHeading.slice(0, nextHeadingMatch.index) : afterHeading).trim();

if (!notes) {
  console.error(`CHANGELOG.md section for ${requestedVersion} is empty.`);
  process.exit(1);
}

process.stdout.write(`${notes}\n`);
