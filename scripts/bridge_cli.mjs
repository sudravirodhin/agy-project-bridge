#!/usr/bin/env node
/**
 * Operator and fallback CLI for agy-project-bridge.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BridgeStore,
  DEFAULT_TIMEOUT,
  dispatchMessage,
  evaluatePolicy,
  findAgyBinary,
  loadProjects,
} from './bridge_core.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

/**
 * Parses subcommand and flags without external dependencies.
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const bools = new Set(['json', 'yes', 'force', 'help', 'h']);
  const strings = new Set([
    'state-dir', 'projects-dir', 'project', 'title', 'to-project', 'to-conversation-id',
    'to-alias', 'from-project', 'from-conversation-id', 'reply-to', 'subject', 'body',
    'priority', 'ttl-hours', 'conversation-id', 'thread-id', 'status', 'limit',
    'model', 'timeout',
  ]);

  /** @type {Record<string, any>} */
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const inlineVal = eq >= 0 ? tok.slice(eq + 1) : null;

    if (bools.has(key)) {
      if (inlineVal !== null) throw new Error(`Flag --${key} does not accept a value`);
      flags[key] = true;
    } else if (strings.has(key)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length) throw new Error(`Flag --${key} requires a value`);
        val = argv[++i];
      }
      flags[key] = val;
    } else {
      throw new Error(`Unknown option: --${key}`);
    }
  }

  return { flags, positionals };
}

function makeStore(flags) {
  return new BridgeStore({
    stateDir: flags['state-dir'] || null,
    projectsDir: flags['projects-dir'] || null,
  });
}

function cmdProjects(flags) {
  const store = makeStore(flags);
  const summary = store.listProjectsSummary();
  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`Found ${summary.length} project(s):\n`);
  for (const p of summary) {
    const aliases = p.aliases.map((a) => `${a.alias}=${a.conversation_id.slice(0, 8)}`).join(', ') || '-';
    console.log(`  ${p.name.padEnd(28)} | id=${p.id} | unread=${p.unread_count} | aliases=${aliases}`);
  }
}

function cmdAlias(flags, rest) {
  if (rest.length !== 2) throw new Error('alias requires <conversation_id> <alias>');
  const store = makeStore(flags);
  const res = store.registerAlias({
    conversationId: rest[0],
    alias: rest[1],
    project: flags.project || null,
    title: flags.title || null,
  });
  console.log(JSON.stringify(res, null, 2));
}

function cmdSend(flags) {
  if (!flags.body) throw new Error('send requires --body');
  const store = makeStore(flags);
  const msg = store.sendMessage({
    toProject: flags['to-project'] || null,
    subject: flags.subject || '',
    body: flags.body,
    fromProject: flags['from-project'] || null,
    fromConversationId: flags['from-conversation-id'] || '',
    toConversationId: flags['to-conversation-id'] || null,
    toAlias: flags['to-alias'] || null,
    replyTo: flags['reply-to'] || null,
    priority: flags.priority || 'normal',
    ttlHours: flags['ttl-hours'] !== undefined ? Number(flags['ttl-hours']) : null,
    deliveryMode: 'inbox',
  });
  console.log(JSON.stringify(msg, null, 2));
}

function cmdInbox(flags) {
  const store = makeStore(flags);
  const statusFilter = flags.status || 'unread';
  const msgs = store.listInbox({
    project: flags.project || null,
    conversationId: flags['conversation-id'] || null,
    status: statusFilter,
    threadId: flags['thread-id'] || null,
    limit: flags.limit !== undefined ? Number(flags.limit) : 20,
  });
  if (flags.json) {
    console.log(JSON.stringify(msgs, null, 2));
    return;
  }
  console.log(`Messages (${msgs.length}, status=${statusFilter}):\n`);
  for (const m of msgs) {
    const target = m.to_alias || m.to_conversation_id || '(project-inbox)';
    console.log(
      `  ${m.id} | ${String(m.status).padEnd(9)} | ${String(m.priority).padEnd(6)} | hop=${m.hop_count} | ` +
      `${m.from_project_name} -> ${m.to_project_name} [${target}] | ${m.subject}`,
    );
  }
}

function cmdAck(flags, rest) {
  if (rest.length === 0) throw new Error('ack requires at least one message ID');
  const store = makeStore(flags);
  const res = store.ackMessages(rest, flags['conversation-id'] || null);
  console.log(JSON.stringify({ acked_count: res.length, messages: res }, null, 2));
}

async function cmdDispatch(flags, rest) {
  if (rest.length !== 1) throw new Error('dispatch requires <message_id>');
  const store = makeStore(flags);
  const messageId = rest[0];
  const msg = store.getMessage(messageId);
  if (!msg) throw new Error(`Message '${messageId}' not found.`);

  const policy = store.getPolicy();
  const chosenModel = String(flags.model || policy.dispatch_default_model || '').trim();
  if (!flags.yes) {
    const pol = evaluatePolicy(
      policy,
      msg.from_project_id,
      msg.from_project_name,
      msg.to_project_id,
      msg.to_project_name,
      'dispatch',
    );
    console.log(
      JSON.stringify(
        {
          dry_run: true,
          message_id: msg.id,
          from_project: msg.from_project_name,
          to_project: msg.to_project_name,
          subject: msg.subject,
          model: chosenModel || '<required: pass --model>',
          policy_allowed: pol.allowed,
          policy_action: pol.effectiveAction,
          policy_reason: pol.reason,
        },
        null,
        2,
      ),
    );
    return;
  }

  const res = await dispatchMessage(store, messageId, {
    model: chosenModel,
    title: flags.title || null,
    timeout: flags.timeout !== undefined ? Number(flags.timeout) : DEFAULT_TIMEOUT,
    force: Boolean(flags.force),
  });
  console.log(JSON.stringify(res, null, 2));
}

function cmdDoctor(flags) {
  const store = makeStore(flags);
  const status = store.getStatus(5);
  const projects = loadProjects(store.projects_dir);

  /** @type {Map<string, string[]>} */
  const sigs = new Map();
  for (const p of projects) {
    const sig = [...p.resources].sort().join('|');
    const list = sigs.get(sig) || [];
    list.push(p.name);
    sigs.set(sig, list);
  }
  const collisions = [...sigs.values()].filter((names) => names.length > 1);

  const pluginRoot = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const agyBin = findAgyBinary();
  let validateRes = { ran: false };
  if (agyBin && fs.existsSync(path.join(pluginRoot, 'plugin.json'))) {
    const proc = spawnSync(agyBin, ['plugin', 'validate', '--strict', '--json', pluginRoot], {
      encoding: 'utf8',
    });
    validateRes = {
      ran: true,
      exit_code: proc.status ?? 1,
      stdout: String(proc.stdout || '').trim(),
      stderr: String(proc.stderr || '').trim(),
    };
  }

  const modeStr = (p) => (process.platform === 'win32' ? 'windows' : `0o${(fs.statSync(p).mode & 0o777).toString(8)}`);

  console.log(
    JSON.stringify(
      {
        node_version: process.version,
        plugin_root: pluginRoot,
        state_dir: status.state_dir,
        db_path: status.db_path,
        state_dir_mode: modeStr(status.state_dir),
        db_mode: modeStr(status.db_path),
        projects_loaded: projects.length,
        workspace_signature_collisions: collisions,
        message_counts: status.message_counts,
        ls_env_available: status.ls_env_available,
        plugin_validate: validateRes,
      },
      null,
      2,
    ),
  );
}

const HELP_TEXT = `Usage: node bridge_cli.mjs [--state-dir DIR] [--projects-dir DIR] <subcommand> [options]

Manage agy-project-bridge cross-project mailbox and policy.

Subcommands:
  projects [--json]
  status [--limit N]
  alias <conversation_id> <alias> [--project P] [--title T]
  send --body TEXT [--subject S] [--to-project P | --to-alias A | --to-conversation-id ID | --reply-to ID]
  inbox [--project P] [--conversation-id ID] [--thread-id ID] [--status unread|delivered|acked|expired|all] [--limit N] [--json]
  ack <message_id...> [--conversation-id ID]
  dispatch <message_id> [--model M] [--title T] [--timeout S] [--force] [--yes]
  policy
  audit [--limit N]
  delete-message <message_id...> [--yes]
  delete-conversation <conversation_id> [--yes]
  doctor
`;

/**
 * CLI entrypoint.
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    console.log(HELP_TEXT);
    return 2;
  }

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    console.error(HELP_TEXT);
    return 2;
  }

  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(HELP_TEXT);
    return parsed.flags.help ? 0 : 2;
  }

  const subcommand = parsed.positionals[0];
  const rest = parsed.positionals.slice(1);
  const { flags } = parsed;

  try {
    if (subcommand === 'projects') {
      cmdProjects(flags);
    } else if (subcommand === 'status') {
      const store = makeStore(flags);
      console.log(JSON.stringify(store.getStatus(flags.limit !== undefined ? Number(flags.limit) : 15), null, 2));
    } else if (subcommand === 'alias') {
      cmdAlias(flags, rest);
    } else if (subcommand === 'send') {
      cmdSend(flags);
    } else if (subcommand === 'inbox') {
      cmdInbox(flags);
    } else if (subcommand === 'ack') {
      cmdAck(flags, rest);
    } else if (subcommand === 'dispatch') {
      await cmdDispatch(flags, rest);
    } else if (subcommand === 'policy') {
      console.log(JSON.stringify(makeStore(flags).getPolicy(), null, 2));
    } else if (subcommand === 'audit') {
      const status = makeStore(flags).getStatus(flags.limit !== undefined ? Number(flags.limit) : 20);
      console.log(JSON.stringify(status.recent_audit, null, 2));
    } else if (subcommand === 'delete-message') {
      if (rest.length === 0) throw new Error('delete-message requires at least one message ID');
      const store = makeStore(flags);
      if (!flags.yes) {
        console.log(`Dry run (pass --yes to delete messages): ${JSON.stringify(rest)}`);
      } else {
        console.log(JSON.stringify({ deleted_messages: store.deleteMessages(rest) }, null, 2));
      }
    } else if (subcommand === 'delete-conversation') {
      if (rest.length !== 1) throw new Error('delete-conversation requires <conversation_id>');
      const store = makeStore(flags);
      if (!flags.yes) {
        console.log(`Dry run (pass --yes to unregister conversation): ${rest[0]}`);
      } else {
        console.log(JSON.stringify({ deleted_conversations: store.deleteConversation(rest[0]) }, null, 2));
      }
    } else if (subcommand === 'doctor') {
      cmdDoctor(flags);
    } else {
      console.error(`Error: Unknown subcommand '${subcommand}'\n`);
      console.error(HELP_TEXT);
      return 2;
    }
    return 0;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
