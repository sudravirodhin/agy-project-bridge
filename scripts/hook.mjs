#!/usr/bin/env node
/**
 * Fail-open lifecycle hook handler (SessionStart, PreInvocation, Stop) for agy-project-bridge.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BridgeStore,
  formatProvenanceBundle,
  resolveProjectFromWorkspaces,
} from './bridge_core.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

/**
 * Handles a parsed hook stdin payload and returns JSON response or `{}` when idle.
 * @param {Record<string, any>} payload
 * @returns {Record<string, any>}
 */
export function handleHookPayload(payload) {
  const event = String(payload.hookEventName || '').trim();
  const convId = String(payload.conversationId || '').trim();
  if (!convId) {
    return {};
  }

  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : null;
  const cwd = payload.cwd ? String(payload.cwd) : null;
  const transcriptPath = payload.transcriptPath ? String(payload.transcriptPath) : null;

  const store = new BridgeStore();
  const [projId, projName] = resolveProjectFromWorkspaces({
    workspacePaths,
    cwd,
    projectsDir: store.projects_dir,
    envProjectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
  });

  store.upsertConversation({
    conversationId: convId,
    projectId: projId,
    projectName: projName,
    cwd,
    workspacePaths,
    transcriptPath,
  });

  const maxHops = Number(store.getPolicy().max_hops_per_thread ?? 4);

  if (event === 'SessionStart' || event === 'PreInvocation') {
    const claimed = store.claimUnreadMessages({
      conversationId: convId,
      projectId: projId,
      directOnly: false,
    });
    if (claimed.length === 0) {
      return {};
    }
    const text = formatProvenanceBundle(claimed, maxHops);
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    };
  }

  if (event === 'Stop') {
    const termReason = String(payload.terminationReason || '').trim();
    const continuationActive = Boolean(payload.continuationActive);
    if (termReason !== 'NO_TOOL_CALL' || continuationActive) {
      return {};
    }
    const claimed = store.claimUnreadMessages({
      conversationId: convId,
      projectId: projId,
      directOnly: true,
    });
    if (claimed.length === 0) {
      return {};
    }
    return {
      decision: 'continue',
      reason: formatProvenanceBundle(claimed, maxHops),
    };
  }

  return {};
}

/**
 * CLI entrypoint reading stdin JSON and always failing open with `{}`.
 * @returns {number}
 */
export function main() {
  let out = {};
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : {};
    const payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    out = handleHookPayload(payload);
  } catch (err) {
    if (process.env.AGY_BRIDGE_DEBUG === '1') {
      process.stderr.write(`[agy-project-bridge-hook] fail-open on error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    out = {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  process.exitCode = main();
}
