#!/usr/bin/env node
/**
 * Cross-platform dry-run-first non-destructive installer for the agy-project-bridge plugin.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BridgeStore,
  findAgyBinary,
  getStateDir,
} from './bridge_core.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const PLUGIN_ID = 'agy-project-bridge';
const SKIP_DIR_NAMES = new Set(['node_modules', 'tools', '__pycache__', '.pytest_cache', '.mypy_cache']);
const SKIP_FILE_NAMES = new Set(['AGENTS.md']);
const SKIP_SUFFIXES = new Set(['.pyc', '.pyo']);

/**
 * Formats an executable path safely for a shell hook command string.
 * @param {string} nodeCmd
 * @returns {string}
 */
export function quoteNodeCommand(nodeCmd) {
  const s = String(nodeCmd || 'node').trim();
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) {
    return s;
  }
  return `"${s.replaceAll('"', '\\"')}"`;
}

/**
 * Adapts `mcp_config.json` to invoke `${PLUGIN_ROOT}/scripts/mcp_server.mjs` with `nodeCmd`.
 * @param {Record<string, any>} raw
 * @param {string} nodeCmd
 */
export function adaptMcpConfig(raw, nodeCmd) {
  const out = structuredClone(raw);
  const srv = out.mcpServers?.bridge || out.mcpServers?.[PLUGIN_ID];
  if (srv && typeof srv === 'object') {
    srv.command = nodeCmd;
    srv.args = ['${PLUGIN_ROOT}/scripts/mcp_server.mjs'];
  }
  return out;
}

/**
 * Adapts `hooks.json` handlers to run `./scripts/hook.mjs` with the configured Node binary.
 * @param {Record<string, any>} raw
 * @param {string} nodeCmd
 */
export function adaptHooksConfig(raw, nodeCmd) {
  const out = structuredClone(raw);
  const quoted = quoteNodeCommand(nodeCmd);
  const group = out['agy-project-bridge-mailbox'];
  if (group && typeof group === 'object') {
    for (const handlers of Object.values(group)) {
      if (!Array.isArray(handlers)) continue;
      for (const h of handlers) {
        if (h && typeof h === 'object' && typeof h.command === 'string') {
          h.command = `${quoted} ./scripts/hook.mjs`;
        }
      }
    }
  }
  return out;
}

/**
 * Recursively collects installable plugin source files while skipping dotfiles, build/cache, and bytecode.
 * @param {string} sourceDir
 * @returns {string[]}
 */
function collectSourceFiles(sourceDir) {
  /** @type {string[]} */
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        !SKIP_FILE_NAMES.has(entry.name) &&
        !SKIP_SUFFIXES.has(path.extname(entry.name).toLowerCase())
      ) {
        files.push(full);
      }
    }
  };
  walk(sourceDir);
  return files;
}

function formatUtcTimestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function uniqueBackupDir(backupRoot, baseName) {
  let candidate = path.join(backupRoot, baseName);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(backupRoot, `${baseName}-${i++}`);
  }
  return candidate;
}

/**
 * Moves entries inside a locked directory (e.g. Windows CWD lock held by a
 * running MCP server process) into `dstDir` without ever calling `rm` / `unlink`.
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {typeof fs.renameSync} [renameFn]
 */
function moveDirContentsSafely(srcDir, dstDir, renameFn = fs.renameSync) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(dstDir, entry.name);
    try {
      renameFn(from, to);
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if ((code === 'EBUSY' || code === 'EPERM') && entry.isDirectory()) {
        moveDirContentsSafely(from, to, renameFn);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Moves prior installation into `backupRoot` without ever calling `rm` / `unlink`.
 * Falls back to moving directory contents when the directory itself is locked
 * (`EBUSY` / `EPERM`, e.g. Windows CWD lock held by an active MCP server).
 * @param {string} destDir
 * @param {string} backupDir
 * @param {typeof fs.renameSync} [renameFn]
 */
export function backupExistingDirSafely(destDir, backupDir, renameFn = fs.renameSync) {
  fs.mkdirSync(path.dirname(backupDir), { recursive: true });
  const fallbackSameMount = () =>
    uniqueBackupDir(path.dirname(destDir), `.${PLUGIN_ID}-backup-${formatUtcTimestamp()}`);

  const moveWithLockFallback = (targetBackup) => {
    try {
      renameFn(destDir, targetBackup);
      return targetBackup;
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'EBUSY' || code === 'EPERM') {
        moveDirContentsSafely(destDir, targetBackup, renameFn);
        return targetBackup;
      }
      throw err;
    }
  };

  try {
    return moveWithLockFallback(backupDir);
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'EXDEV') {
      return moveWithLockFallback(fallbackSameMount());
    }
    throw err;
  }
}

/**
 * Installs `agy-project-bridge` cleanly (dry-run by default; zero `rm`/`unlink`).
 * @param {{
 *   sourceDir: string,
 *   destDir: string,
 *   stateDir: string,
 *   backupRoot: string,
 *   nodeCmd?: string,
 *   execute?: boolean,
 *   runValidate?: boolean
 * }} options
 */
export function installPlugin({
  sourceDir,
  destDir,
  stateDir,
  backupRoot,
  nodeCmd = 'node',
  execute = false,
  runValidate = true,
}) {
  const sourceFiles = collectSourceFiles(sourceDir);
  const targetBackupDir = uniqueBackupDir(backupRoot, `${PLUGIN_ID}-${formatUtcTimestamp()}`);
  const exists = fs.existsSync(destDir);

  /** @type {Record<string, any>} */
  const plan = {
    dry_run: !execute,
    source_dir: sourceDir,
    dest_dir: destDir,
    state_dir: stateDir,
    node_command: nodeCmd,
    files_count: sourceFiles.length,
    would_backup_existing: exists,
    backup_dir: exists ? targetBackupDir : null,
    policy_exists: fs.existsSync(path.join(stateDir, 'policy.json')),
    db_exists: fs.existsSync(path.join(stateDir, 'bridge.db')),
  };

  if (!execute) {
    return plan;
  }

  if (exists) {
    plan.backup_dir = backupExistingDirSafely(destDir, targetBackupDir);
  }

  fs.mkdirSync(destDir, { recursive: true });
  for (const src of sourceFiles) {
    const rel = path.relative(sourceDir, src);
    const relPosix = rel.replaceAll('\\', '/');
    const dst = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });

    if (relPosix === 'mcp_config.json') {
      const data = adaptMcpConfig(JSON.parse(fs.readFileSync(src, 'utf8')), nodeCmd);
      fs.writeFileSync(dst, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } else if (relPosix === 'hooks.json') {
      const data = adaptHooksConfig(JSON.parse(fs.readFileSync(src, 'utf8')), nodeCmd);
      fs.writeFileSync(dst, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } else {
      fs.copyFileSync(src, dst);
      if (process.platform !== 'win32' && src.endsWith('.mjs')) {
        fs.chmodSync(dst, 0o755);
      }
    }
  }

  const store = new BridgeStore({ stateDir });
  plan.policy_initialized = path.join(store.state_dir, 'policy.json');
  plan.db_initialized = store.db_path;

  if (runValidate) {
    const agyBin = findAgyBinary();
    if (agyBin) {
      const proc = spawnSync(agyBin, ['plugin', 'validate', '--strict', '--json', destDir], {
        encoding: 'utf8',
      });
      plan.plugin_validate = {
        exit_code: proc.status ?? 1,
        stdout: String(proc.stdout || '').trim(),
        stderr: String(proc.stderr || '').trim(),
      };
    } else {
      plan.plugin_validate = { skipped: 'agy binary not found on PATH' };
    }
  }

  return plan;
}

const HELP_TEXT = `Usage: node install.mjs [options]

Install agy-project-bridge plugin cleanly (dry-run by default; zero rm).

Options:
  --source <dir>       Source plugin directory
  --dest <dir>         Target installed plugin directory (default: ~/.gemini/config/plugins/agy-project-bridge)
  --state-dir <dir>    Persistent bridge state directory (default: ~/.gemini/agy-project-bridge)
  --backup-dir <dir>   Backup root when replacing an existing install
  --node <cmd>         Node.js executable name or path written into hooks.json & mcp_config.json (default: node)
  --pin-node           Pin process.execPath into hooks.json & mcp_config.json (recommended when using nvm/fnm)
  --no-validate        Skip agy plugin validate
  --yes                Execute installation (default is dry-run)
  -h, --help           Show this help message
`;

/**
 * CLI entrypoint.
 * @param {string[]} [argv]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2)) {
  const bools = new Set(['pin-node', 'no-validate', 'yes', 'help', 'h']);
  const strings = new Set(['source', 'dest', 'state-dir', 'backup-dir', 'node']);
  /** @type {Record<string, any>} */
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      console.log(HELP_TEXT);
      return 0;
    }
    if (!tok.startsWith('--')) {
      console.error(`Error: Unexpected argument ${tok}\n${HELP_TEXT}`);
      return 2;
    }
    const eq = tok.indexOf('=');
    const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const val = eq >= 0 ? tok.slice(eq + 1) : null;
    if (bools.has(key)) {
      flags[key] = true;
    } else if (strings.has(key)) {
      if (val !== null) flags[key] = val;
      else if (i + 1 < argv.length) flags[key] = argv[++i];
      else {
        console.error(`Error: --${key} requires a value`);
        return 2;
      }
    } else {
      console.error(`Error: Unknown option --${key}\n${HELP_TEXT}`);
      return 2;
    }
  }

  const defaultSource = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const expand = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p));
  const sourceDir = expand(flags.source || defaultSource);
  const destDir = expand(flags.dest || path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_ID));
  const stateDir = expand(flags['state-dir'] || getStateDir());
  const backupRoot = expand(flags['backup-dir'] || path.join(os.homedir(), '.gemini', 'config', 'plugins-backup'));
  const nodeCmd = flags.node || (flags['pin-node'] ? process.execPath : 'node');

  const result = installPlugin({
    sourceDir,
    destDir,
    stateDir,
    backupRoot,
    nodeCmd,
    execute: Boolean(flags.yes),
    runValidate: !flags['no-validate'],
  });
  console.log(JSON.stringify(result, null, 2));
  const val = result.plugin_validate || {};
  return val.exit_code && val.exit_code !== 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  process.exitCode = main();
}
