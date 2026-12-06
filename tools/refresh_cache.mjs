#!/usr/bin/env node
/**
 * Refreshes `.cache/codebase_index.md` via repo-token-optimizer without adding npm dependencies.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_CANDIDATES = ['src', 'app', 'lib', 'pkg', 'cmd', 'Scripts', 'scripts', 'skills', 'tools'];

function resolveGenerator() {
  const candidates = [
    process.env.REPO_TOKEN_OPTIMIZER_BIN,
    path.resolve(REPO_ROOT, '..', 'repo-token-optimizer', 'skills', 'repo-token-optimizer', 'scripts', 'generate_cache.mjs'),
    path.join(os.homedir(), '.gemini', 'config', 'skills', 'repo-token-optimizer', 'scripts', 'generate_cache.mjs'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return null;
}

const generator = resolveGenerator();
if (!generator) {
  console.error(
    'Error: repo-token-optimizer generate_cache.mjs not found.\n' +
    'Install repo-token-optimizer (~/.gemini/config/skills/repo-token-optimizer), clone sibling ../repo-token-optimizer,\n' +
    'or set REPO_TOKEN_OPTIMIZER_BIN=/path/to/generate_cache.mjs.',
  );
  process.exit(1);
}

const rootEntries = new Set(fs.readdirSync(REPO_ROOT));
const srcDirs = SRC_CANDIDATES.filter((dir) => {
  if (!rootEntries.has(dir)) {
    return false;
  }
  try {
    return fs.statSync(path.join(REPO_ROOT, dir)).isDirectory();
  } catch {
    return false;
  }
});

const args = [
  generator,
  '--root',
  REPO_ROOT,
  '--out',
  path.join(REPO_ROOT, '.cache', 'codebase_index.md'),
  '--max-bytes',
  '8000',
];
if (srcDirs.length > 0 && !process.argv.slice(2).includes('--src')) {
  args.push('--src', srcDirs.join(','));
}
args.push(...process.argv.slice(2));

const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (res.error) {
  console.error(`Error launching generator: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
