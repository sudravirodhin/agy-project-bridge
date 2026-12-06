#!/usr/bin/env node
/**
 * Zero-dependency Node.js ESM stdio JSON-RPC 2.0 MCP server for agy-project-bridge.
 */
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  BridgePolicyError,
  BridgeStore,
  dispatchMessage,
} from './bridge_core.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const SERVER_NAME = 'agy-project-bridge';
export const SERVER_VERSION = '1.0.0';
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

export const TOOLS = [
  {
    name: 'bridge_list_projects',
    description: 'List Antigravity projects, registered conversation aliases, recent conversations, unread counts, and active policy.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bridge_register_alias',
    description: 'Bind a short lowercase alias (e.g. infra-lead) to a conversation_id so other projects can address it directly.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Conversation ID to bind.' },
        alias: { type: 'string', description: 'Lowercase alias (a-z, 0-9, ., _, -).' },
        project: { type: 'string', description: 'Optional project name or UUID.' },
        title: { type: 'string', description: 'Optional descriptive title.' },
      },
      required: ['conversation_id', 'alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_send',
    description: 'Queue a cross-project message or reply to a target project, alias, or conversation_id.',
    inputSchema: {
      type: 'object',
      properties: {
        to_project: { type: 'string', description: 'Target project name or UUID (optional if to_alias or reply_to is provided).' },
        to_conversation_id: { type: 'string', description: 'Optional target conversation ID for direct delivery.' },
        to_alias: { type: 'string', description: 'Optional registered alias of target conversation.' },
        subject: { type: 'string', description: 'Short message subject (optional if reply_to is set).' },
        body: { type: 'string', description: 'Message body (max policy max_body_bytes).' },
        from_project: { type: 'string', description: 'Optional sender project name or UUID.' },
        from_conversation_id: { type: 'string', description: 'Caller conversation ID for thread replies and rate accounting.' },
        reply_to: { type: 'string', description: 'Optional parent message ID being replied to.' },
        priority: { type: 'string', enum: ['low', 'normal', 'urgent'], default: 'normal' },
        ttl_hours: { type: 'number', description: 'Optional message TTL in hours.' },
      },
      required: ['body'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_inbox',
    description: 'Read cross-project mailbox messages filtered by project, conversation_id, thread_id, or status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project name or UUID filter.' },
        conversation_id: { type: 'string', description: 'Optional conversation ID filter.' },
        status: { type: 'string', enum: ['unread', 'delivered', 'acked', 'expired', 'all'], default: 'unread' },
        thread_id: { type: 'string', description: 'Optional thread ID filter.' },
        limit: { type: 'integer', default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_ack',
    description: 'Acknowledge handled cross-project message ID(s).',
    inputSchema: {
      type: 'object',
      properties: {
        message_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Message IDs to mark acked.',
        },
        conversation_id: { type: 'string', description: 'Optional acknowledging conversation ID.' },
      },
      required: ['message_ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_dispatch',
    description: 'Store a cross-project handoff message and spawn a fresh conversation in to_project via CreateConversation.',
    inputSchema: {
      type: 'object',
      properties: {
        to_project: { type: 'string', description: 'Target project name or UUID.' },
        subject: { type: 'string', description: 'Task handoff subject.' },
        body: { type: 'string', description: 'Task handoff details and instructions.' },
        model: { type: 'string', description: 'Explicit model tier or ID (or policy dispatch_default_model).' },
        title: { type: 'string', description: 'Optional custom title for the spawned conversation.' },
        from_project: { type: 'string', description: 'Optional sender project name or UUID.' },
        from_conversation_id: { type: 'string', description: 'Caller conversation ID.' },
        priority: { type: 'string', enum: ['low', 'normal', 'urgent'], default: 'normal' },
      },
      required: ['to_project', 'subject', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_status',
    description: 'Inspect agy-project-bridge store paths, policy summary, unread counts, aliases, and recent audit log.',
    inputSchema: {
      type: 'object',
      properties: {
        audit_limit: { type: 'integer', default: 15 },
      },
      additionalProperties: false,
    },
  },
];

function errorResponse(reqId, code, message) {
  return {
    jsonrpc: '2.0',
    id: reqId,
    error: { code, message },
  };
}

class UnknownToolError extends Error {}

/**
 * Dispatches one MCP tool invocation against BridgeStore.
 * @param {BridgeStore} store
 * @param {string} name
 * @param {Record<string, any>} args
 */
async function handleToolCall(store, name, args) {
  if (name === 'bridge_list_projects') {
    return {
      projects: store.listProjectsSummary(),
      policy: store.getPolicy(),
    };
  }
  if (name === 'bridge_register_alias') {
    return store.registerAlias({
      conversationId: String(args.conversation_id || ''),
      alias: String(args.alias || ''),
      project: args.project ?? null,
      title: args.title ?? null,
    });
  }
  if (name === 'bridge_send') {
    return store.sendMessage({
      toProject: args.to_project ?? null,
      subject: String(args.subject || ''),
      body: String(args.body || ''),
      fromProject: args.from_project ?? null,
      fromConversationId: args.from_conversation_id ?? null,
      toConversationId: args.to_conversation_id ?? null,
      toAlias: args.to_alias ?? null,
      replyTo: args.reply_to ?? null,
      priority: String(args.priority || 'normal'),
      ttlHours: args.ttl_hours ?? null,
      deliveryMode: 'inbox',
    });
  }
  if (name === 'bridge_inbox') {
    const msgs = store.listInbox({
      project: args.project ?? null,
      conversationId: args.conversation_id ?? null,
      status: String(args.status || 'unread'),
      threadId: args.thread_id ?? null,
      limit: Number(args.limit ?? 20),
    });
    return { count: msgs.length, messages: msgs };
  }
  if (name === 'bridge_ack') {
    const acked = store.ackMessages(args.message_ids || [], args.conversation_id ?? null);
    return { acked_count: acked.length, messages: acked };
  }
  if (name === 'bridge_dispatch') {
    const chosenModel = String(args.model || store.getPolicy().dispatch_default_model || '').trim();
    if (!chosenModel) {
      throw new Error(
        'An explicit model is required for dispatch (pass model=... or set dispatch_default_model in policy.json).',
      );
    }
    const hasLs = Boolean(
      String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
      String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
    );
    const mode = hasLs ? 'dispatch' : 'dispatch_queued';
    const msg = store.sendMessage({
      toProject: args.to_project ?? null,
      subject: String(args.subject || ''),
      body: String(args.body || ''),
      fromProject: args.from_project ?? null,
      fromConversationId: args.from_conversation_id ?? null,
      priority: String(args.priority || 'normal'),
      deliveryMode: mode,
    });
    return await dispatchMessage(store, msg.id, {
      model: chosenModel,
      title: args.title ?? null,
    });
  }
  if (name === 'bridge_status') {
    return store.getStatus(Number(args.audit_limit ?? 15));
  }
  throw new UnknownToolError(`Unknown tool: ${name}`);
}

/**
 * Processes one parsed JSON-RPC 2.0 request object and returns the response payload (or null for notifications).
 * @param {BridgeStore} store
 * @param {Record<string, any>} req
 */
export async function processRequest(store, req) {
  const method = req.method;
  const reqId = req.id === undefined ? null : req.id;
  const params = req.params && typeof req.params === 'object' ? req.params : {};

  if (typeof method !== 'string') {
    return reqId !== null ? errorResponse(reqId, -32600, 'Invalid Request: missing method') : null;
  }
  if (reqId === null) {
    return null;
  }

  if (method === 'initialize') {
    const clientProto = String(params.protocolVersion || DEFAULT_PROTOCOL_VERSION);
    const proto = SUPPORTED_PROTOCOL_VERSIONS.has(clientProto) ? clientProto : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id: reqId,
      result: {
        protocolVersion: proto,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: reqId, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: reqId, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const toolArgs = params.arguments ?? {};
    if (typeof toolName !== 'string' || !toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      return errorResponse(reqId, -32602, 'Invalid params for tools/call');
    }
    try {
      const payload = await handleToolCall(store, toolName, toolArgs);
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError: false,
        },
      };
    } catch (err) {
      if (err instanceof UnknownToolError) {
        return errorResponse(reqId, -32602, err.message);
      }
      if (err instanceof BridgePolicyError || err instanceof Error) {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            content: [{ type: 'text', text: `Error: ${err.message}` }],
            isError: true,
          },
        };
      }
      throw err;
    }
  }

  return errorResponse(reqId, -32601, `Method not found: ${method}`);
}

/**
 * Runs stdio JSON-RPC loop sequentially over stdin lines.
 */
export async function main() {
  const store = new BridgeStore();
  if (process.env.AGY_BRIDGE_DEBUG === '1') {
    process.stderr.write(`[agy-project-bridge-mcp] started with state_dir=${store.state_dir}\n`);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const writeLine = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      writeLine(errorResponse(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`));
      continue;
    }
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      writeLine(errorResponse(null, -32600, 'Invalid Request: expected JSON object'));
      continue;
    }
    const resp = await processRequest(store, req);
    if (resp !== null) {
      writeLine(resp);
    }
  }

  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
