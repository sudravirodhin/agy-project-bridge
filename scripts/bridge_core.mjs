/**
 * SQLite WAL mailbox, conversation registry, and active dispatch runner for agy-project-bridge.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  ACTION_SEVERITY,
  ALIAS_RE,
  BridgePolicyError,
  DEFAULT_POLICY,
  DEFAULT_PROJECTS_DIR,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DEFAULT_STATE_DIR,
  DEFAULT_TIMEOUT,
  VALID_ACTIONS,
  VALID_PRIORITIES,
  buildDispatchPrompt,
  callConversationService,
  ensureDbPermissions,
  ensureDir0700,
  ensureFile0600,
  ensurePolicyFile,
  evaluatePolicy,
  findAgyBinary,
  formatProvenanceBundle,
  getProjectsDir,
  getStateDir,
  loadPolicy,
  loadProjects,
  mergePolicyDefaults,
  normalizeFsPath,
  resolveProject,
  resolveProjectFromWorkspaces,
  sanitizePeerText,
  utcIso,
} from './_bridge_utils.mjs';

export {
  ACTION_SEVERITY,
  ALIAS_RE,
  BridgePolicyError,
  DEFAULT_POLICY,
  DEFAULT_PROJECTS_DIR,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DEFAULT_STATE_DIR,
  DEFAULT_TIMEOUT,
  VALID_ACTIONS,
  VALID_PRIORITIES,
  buildDispatchPrompt,
  callConversationService,
  ensureDbPermissions,
  ensureDir0700,
  ensureFile0600,
  ensurePolicyFile,
  evaluatePolicy,
  findAgyBinary,
  formatProvenanceBundle,
  getProjectsDir,
  getStateDir,
  loadPolicy,
  loadProjects,
  mergePolicyDefaults,
  normalizeFsPath,
  resolveProject,
  resolveProjectFromWorkspaces,
  sanitizePeerText,
};

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS conversations (
    conversation_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    alias TEXT,
    title TEXT,
    cwd TEXT,
    workspace_paths_json TEXT,
    transcript_path TEXT,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_alias
    ON conversations(alias) WHERE alias IS NOT NULL AND alias != '';

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    parent_message_id TEXT,
    from_project_id TEXT NOT NULL,
    from_project_name TEXT NOT NULL,
    from_conversation_id TEXT NOT NULL,
    from_alias TEXT,
    to_project_id TEXT NOT NULL,
    to_project_name TEXT NOT NULL,
    to_conversation_id TEXT,
    to_alias TEXT,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal',
    hop_count INTEGER NOT NULL DEFAULT 1,
    delivery_mode TEXT NOT NULL DEFAULT 'inbox',
    dispatched_conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'unread',
    delivered_to_conversation_id TEXT,
    delivered_at TEXT,
    acked_by_conversation_id TEXT,
    acked_at TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_proj_status
    ON messages(to_project_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_conv_status
    ON messages(to_conversation_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_thread
    ON messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_rate
    ON messages(from_conversation_id, from_project_id, created_at);

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    event TEXT NOT NULL,
    from_project_id TEXT,
    to_project_id TEXT,
    message_id TEXT,
    detail TEXT
  );
`;

/**
 * Converts Node SQLite null-prototype row objects into plain mutable JS objects.
 * @param {unknown} row
 * @returns {Record<string, any>}
 */
function plainRow(row) {
  return { .../** @type {Record<string, any>} */ (row) };
}

/**
 * SQLite WAL mailbox, conversation registry, and policy/audit store.
 */
export class BridgeStore {
  /**
   * @param {{ stateDir?: string | null, projectsDir?: string | null }} [options]
   */
  constructor({ stateDir = null, projectsDir = null } = {}) {
    this.state_dir = stateDir ? String(stateDir) : getStateDir();
    this.projects_dir = projectsDir ? String(projectsDir) : getProjectsDir();
    ensureDir0700(this.state_dir);
    ensurePolicyFile(this.state_dir);
    this.db_path = path.join(this.state_dir, 'bridge.db');
    this._initDb();
  }

  /**
   * Opens SQLite WAL connection configured with busy_timeout=5000 and foreign_keys=ON.
   * @returns {DatabaseSync}
   */
  _connect() {
    const db = new DatabaseSync(this.db_path);
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    return db;
  }

  /**
   * Runs a callback inside a BEGIN IMMEDIATE transaction with automatic ROLLBACK on throw.
   * @template T
   * @param {DatabaseSync} db
   * @param {(db: DatabaseSync) => T} fn
   * @returns {T}
   */
  _withImmediateTx(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure after closed/failed tx
      }
      throw err;
    }
  }

  _initDb() {
    const db = this._connect();
    try {
      db.exec(SCHEMA_SQL);
    } finally {
      db.close();
    }
    ensureDbPermissions(this.db_path);
  }

  _audit(db, event, { fromProjectId = null, toProjectId = null, messageId = null, detail = null } = {}) {
    db.prepare(
      'INSERT INTO audit_log (ts, event, from_project_id, to_project_id, message_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(utcIso(), event, fromProjectId, toProjectId, messageId, detail);
  }

  _expireStale(db, nowIso) {
    const info = db.prepare(
      "UPDATE messages SET status = 'expired' WHERE status = 'unread' AND expires_at IS NOT NULL AND expires_at != '' AND expires_at <= ?",
    ).run(nowIso);
    return Number(info.changes || 0);
  }

  getPolicy() {
    return loadPolicy(this.state_dir);
  }

  upsertConversation({
    conversationId,
    projectId,
    projectName,
    cwd = null,
    workspacePaths = null,
    transcriptPath = null,
    title = null,
  }) {
    const cid = String(conversationId || '').trim();
    if (!cid) {
      throw new Error('conversation_id cannot be empty.');
    }
    const now = utcIso();
    const wsJson = workspacePaths !== null ? JSON.stringify([...workspacePaths]) : null;
    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        const existing = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(cid);
        if (!existing) {
          db.prepare(
            `INSERT INTO conversations (
              conversation_id, project_id, project_name, alias, title,
              cwd, workspace_paths_json, transcript_path, last_seen_at, created_at
            ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
          ).run(cid, projectId, projectName, title, cwd, wsJson, transcriptPath, now, now);
        } else {
          db.prepare(
            `UPDATE conversations
             SET project_id = ?,
                 project_name = ?,
                 title = COALESCE(?, title),
                 cwd = COALESCE(?, cwd),
                 workspace_paths_json = COALESCE(?, workspace_paths_json),
                 transcript_path = COALESCE(?, transcript_path),
                 last_seen_at = ?
             WHERE conversation_id = ?`,
          ).run(projectId, projectName, title, cwd, wsJson, transcriptPath, now, cid);
        }
        return plainRow(db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(cid));
      });
    } finally {
      db.close();
    }
  }

  registerAlias({ conversationId, alias, project = null, title = null }) {
    const cid = String(conversationId || '').trim();
    if (!cid) {
      throw new Error('conversation_id is required to register an alias.');
    }
    const cleanAlias = String(alias || '').trim().toLowerCase();
    if (!ALIAS_RE.test(cleanAlias)) {
      throw new Error(`Invalid alias '${alias}'. Use 1-64 lowercase alphanumeric chars, '.', '_', or '-'.`);
    }

    const now = utcIso();
    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        const existing = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(cid);
        let projId;
        let projName;
        if (project) {
          [projId, projName] = resolveProject(project, this.projects_dir);
        } else if (existing) {
          projId = existing.project_id;
          projName = existing.project_name;
        } else {
          [projId, projName] = resolveProjectFromWorkspaces({
            projectsDir: this.projects_dir,
            envProjectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
          });
        }

        let previousHolder = null;
        const holder = db.prepare('SELECT conversation_id FROM conversations WHERE alias = ? AND conversation_id != ?').get(cleanAlias, cid);
        if (holder) {
          previousHolder = holder.conversation_id;
          db.prepare('UPDATE conversations SET alias = NULL WHERE conversation_id = ?').run(previousHolder);
        }

        if (!existing) {
          db.prepare(
            `INSERT INTO conversations (
              conversation_id, project_id, project_name, alias, title,
              cwd, workspace_paths_json, transcript_path, last_seen_at, created_at
            ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
          ).run(cid, projId, projName, cleanAlias, title, now, now);
        } else {
          db.prepare(
            `UPDATE conversations
             SET project_id = ?, project_name = ?, alias = ?, title = COALESCE(?, title), last_seen_at = ?
             WHERE conversation_id = ?`,
          ).run(projId, projName, cleanAlias, title, now, cid);
        }

        this._audit(db, 'alias_registered', {
          fromProjectId: projId,
          detail: JSON.stringify({ conversation_id: cid, alias: cleanAlias, reassigned_from: previousHolder }),
        });

        const row = plainRow(db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(cid));
        if (previousHolder) {
          row.reassigned_from_conversation_id = previousHolder;
        }
        return row;
      });
    } finally {
      db.close();
    }
  }

  getConversationRecord(conversationId) {
    const db = this._connect();
    try {
      const row = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(conversationId);
      return row ? plainRow(row) : null;
    } finally {
      db.close();
    }
  }

  sendMessage({
    toProject = null,
    subject = '',
    body = '',
    fromProject = null,
    fromConversationId = null,
    toConversationId = null,
    toAlias = null,
    replyTo = null,
    priority = 'normal',
    ttlHours = null,
    deliveryMode = 'inbox',
  } = {}) {
    const prio = String(priority || 'normal').trim().toLowerCase();
    if (!VALID_PRIORITIES.includes(prio)) {
      throw new Error(`Invalid priority '${priority}'; expected one of ${VALID_PRIORITIES.join(', ')}.`);
    }
    const cleanBody = String(body || '').trim();
    if (!cleanBody) {
      throw new Error('Message body cannot be empty.');
    }

    const policy = this.getPolicy();
    const nowDt = new Date();
    const nowIso = utcIso(nowDt);

    const db = this._connect();
    try {
      const msg = this._withImmediateTx(db, () => {
        let parent = null;
        if (replyTo) {
          parent = db.prepare('SELECT * FROM messages WHERE id = ?').get(String(replyTo).trim());
          if (!parent) {
            throw new Error(`Parent message '${replyTo}' not found.`);
          }
        }

        let cleanSubject = String(subject || '').trim();
        if (!cleanSubject && parent) {
          const psub = String(parent.subject);
          cleanSubject = psub.toLowerCase().startsWith('re:') ? psub : `Re: ${psub}`;
        }
        if (!cleanSubject) {
          throw new Error('Message subject cannot be empty.');
        }

        const fromCid = String(fromConversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
        let fromAlias = null;
        let fromRec = null;
        if (fromCid) {
          fromRec = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(fromCid);
          if (fromRec) {
            fromAlias = fromRec.alias;
          }
        }

        let fromProjId;
        let fromProjName;
        if (fromProject) {
          [fromProjId, fromProjName] = resolveProject(fromProject, this.projects_dir);
        } else if (fromRec) {
          fromProjId = fromRec.project_id;
          fromProjName = fromRec.project_name;
        } else if (process.env.ANTIGRAVITY_PROJECT_ID) {
          const envPid = process.env.ANTIGRAVITY_PROJECT_ID.trim();
          try {
            [fromProjId, fromProjName] = resolveProject(envPid, this.projects_dir);
          } catch {
            fromProjId = envPid;
            fromProjName = envPid;
          }
        } else {
          fromProjId = DEFAULT_PROJECT_ID;
          fromProjName = DEFAULT_PROJECT_NAME;
        }

        let targetCid = String(toConversationId || '').trim() || null;
        let targetAlias = String(toAlias || '').trim().toLowerCase() || null;
        let targetProjId = null;
        let targetProjName = null;

        if (targetAlias) {
          const aliasRow = db.prepare('SELECT * FROM conversations WHERE alias = ?').get(targetAlias);
          if (!aliasRow) {
            throw new Error(`Target alias '${toAlias}' is not registered.`);
          }
          targetCid = aliasRow.conversation_id;
          targetProjId = aliasRow.project_id;
          targetProjName = aliasRow.project_name;
        }

        if (targetCid && targetProjId === null) {
          const cidRow = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(targetCid);
          if (cidRow) {
            targetProjId = cidRow.project_id;
            targetProjName = cidRow.project_name;
            targetAlias = targetAlias || cidRow.alias;
          }
        }

        if (toProject) {
          const [resolvedId, resolvedName] = resolveProject(toProject, this.projects_dir);
          if (targetProjId && targetProjId !== resolvedId) {
            throw new Error(
              `Target conversation/alias belongs to ${targetProjName} (${targetProjId}), not ${resolvedName} (${resolvedId}).`,
            );
          }
          targetProjId = resolvedId;
          targetProjName = resolvedName;
        } else if (targetProjId === null && parent) {
          targetProjId = parent.from_project_id;
          targetProjName = parent.from_project_name;
          const pFromCid = String(parent.from_conversation_id || '').trim();
          if (pFromCid && !pFromCid.startsWith('cli')) {
            targetCid = pFromCid;
          }
          targetAlias = targetAlias || parent.from_alias;
        }

        if (!targetProjId || !targetProjName) {
          throw new Error('Specify to_project, to_alias, a registered to_conversation_id, or reply_to.');
        }

        const maxBytes = Number(policy.max_body_bytes ?? 16384);
        const bodyBytes = Buffer.byteLength(cleanBody, 'utf8');
        if (bodyBytes > maxBytes) {
          this._audit(db, 'policy_blocked', {
            fromProjectId: fromProjId,
            toProjectId: targetProjId,
            detail: `body_too_large: ${bodyBytes} > ${maxBytes}`,
          });
          throw new BridgePolicyError(`Message body size ${bodyBytes} bytes exceeds max_body_bytes (${maxBytes}).`);
        }

        const hopCount = parent ? Number(parent.hop_count) + 1 : 1;
        const maxHops = Number(policy.max_hops_per_thread ?? 4);
        if (hopCount > maxHops) {
          this._audit(db, 'policy_blocked', {
            fromProjectId: fromProjId,
            toProjectId: targetProjId,
            messageId: parent ? parent.id : null,
            detail: `hop_cap_exceeded: ${hopCount} > ${maxHops}`,
          });
          throw new BridgePolicyError(
            `Thread hop count ${hopCount} exceeds max_hops_per_thread (${maxHops}); hand back to the operator.`,
          );
        }

        const pol = evaluatePolicy(policy, fromProjId, fromProjName, targetProjId, targetProjName, deliveryMode);
        if (!pol.allowed) {
          this._audit(db, 'policy_blocked', {
            fromProjectId: fromProjId,
            toProjectId: targetProjId,
            detail: `${pol.effectiveAction} (${deliveryMode}): ${pol.reason}`,
          });
          throw new BridgePolicyError(
            `Policy blocked ${fromProjName} -> ${targetProjName} (${deliveryMode}): ${pol.reason}`,
          );
        }

        const maxPerMin = Number(policy.max_messages_per_minute_per_source ?? 10);
        if (maxPerMin > 0) {
          const cutoffIso = utcIso(new Date(nowDt.getTime() - 60_000));
          const rowCnt = fromCid
            ? db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE from_conversation_id = ? AND created_at >= ?').get(fromCid, cutoffIso)
            : db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE from_project_id = ? AND created_at >= ?').get(fromProjId, cutoffIso);
          const cnt = Number(rowCnt?.cnt || 0);
          if (cnt >= maxPerMin) {
            this._audit(db, 'policy_blocked', {
              fromProjectId: fromProjId,
              toProjectId: targetProjId,
              detail: `rate_limit_exceeded: ${cnt} >= ${maxPerMin}/min`,
            });
            throw new BridgePolicyError(
              `Rate limit exceeded (${cnt}/${maxPerMin} messages in the last 60s from source).`,
            );
          }
        }

        const msgId = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const threadId = parent ? parent.thread_id : msgId;
        const effectiveTtl = ttlHours !== null && ttlHours !== undefined
          ? Number(ttlHours)
          : Number(policy.default_ttl_hours ?? 168);
        const expiresAt = effectiveTtl !== 0
          ? utcIso(new Date(nowDt.getTime() + effectiveTtl * 3_600_000))
          : null;

        db.prepare(
          `INSERT INTO messages (
            id, thread_id, parent_message_id,
            from_project_id, from_project_name, from_conversation_id, from_alias,
            to_project_id, to_project_name, to_conversation_id, to_alias,
            subject, body, priority, hop_count, delivery_mode,
            dispatched_conversation_id, status, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unread', ?, ?)`,
        ).run(
          msgId,
          threadId,
          parent ? parent.id : null,
          fromProjId,
          fromProjName,
          fromCid,
          fromAlias,
          targetProjId,
          targetProjName,
          targetCid,
          targetAlias,
          cleanSubject,
          cleanBody,
          prio,
          hopCount,
          deliveryMode,
          nowIso,
          expiresAt,
        );

        this._audit(db, 'sent', {
          fromProjectId: fromProjId,
          toProjectId: targetProjId,
          messageId: msgId,
          detail: `mode=${deliveryMode} hop=${hopCount} policy=${pol.effectiveAction}`,
        });

        return plainRow(db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId));
      });

      ensureDbPermissions(this.db_path);
      return msg;
    } finally {
      db.close();
    }
  }

  claimUnreadMessages({ conversationId, projectId, directOnly = false, limit = 10 }) {
    const cid = String(conversationId || '').trim();
    if (!cid) return [];
    const nowIso = utcIso();
    const lim = Math.max(1, Number(limit) || 10);

    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        this._expireStale(db, nowIso);

        const rows = directOnly
          ? db.prepare(
            `SELECT * FROM messages
             WHERE status = 'unread'
               AND to_conversation_id = ?
               AND delivery_mode != 'dispatch_queued'
             ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC
             LIMIT ?`,
          ).all(cid, lim)
          : db.prepare(
            `SELECT * FROM messages
             WHERE status = 'unread'
               AND (
                 to_conversation_id = ?
                 OR (
                   to_project_id = ?
                   AND (to_conversation_id IS NULL OR to_conversation_id = '')
                   AND from_conversation_id != ?
                   AND delivery_mode != 'dispatch_queued'
                 )
               )
             ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC
             LIMIT ?`,
          ).all(cid, projectId, cid, lim);

        if (rows.length === 0) return [];

        const ids = rows.map((r) => r.id);
        const placeholders = ids.map(() => '?').join(',');
        db.prepare(
          `UPDATE messages
           SET status = 'delivered',
               delivered_to_conversation_id = ?,
               delivered_at = ?
           WHERE id IN (${placeholders}) AND status = 'unread'`,
        ).run(cid, nowIso, ...ids);

        for (const r of rows) {
          this._audit(db, 'delivered', {
            fromProjectId: r.from_project_id,
            toProjectId: r.to_project_id,
            messageId: r.id,
            detail: `delivered_to=${cid} direct_only=${directOnly}`,
          });
        }

        const claimed = db.prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...ids);
        const byId = new Map(claimed.map((r) => [r.id, plainRow(r)]));
        return ids.map((id) => byId.get(id)).filter(Boolean);
      });
    } finally {
      db.close();
    }
  }

  listInbox({ project = null, conversationId = null, status = 'unread', threadId = null, limit = 20 } = {}) {
    const nowIso = utcIso();
    const db = this._connect();
    try {
      this._withImmediateTx(db, () => {
        this._expireStale(db, nowIso);
      });

      const clauses = [];
      const params = [];
      if (project) {
        const [pid] = resolveProject(project, this.projects_dir);
        clauses.push('to_project_id = ?');
        params.push(pid);
      }
      if (conversationId) {
        clauses.push("(to_conversation_id = ? OR to_conversation_id IS NULL OR to_conversation_id = '')");
        params.push(String(conversationId).trim());
      }
      if (threadId) {
        clauses.push('thread_id = ?');
        params.push(String(threadId).trim());
      }
      const st = String(status || 'unread').trim().toLowerCase();
      if (st !== 'all') {
        clauses.push('status = ?');
        params.push(st);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(Math.max(1, Math.min(Number(limit) || 20, 200)));

      return db.prepare(
        `SELECT * FROM messages ${where}
         ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at DESC
         LIMIT ?`,
      ).all(...params).map(plainRow);
    } finally {
      db.close();
    }
  }

  getMessage(messageId) {
    const db = this._connect();
    try {
      const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(String(messageId || '').trim());
      return row ? plainRow(row) : null;
    } finally {
      db.close();
    }
  }

  markDispatched(messageId, dispatchedConversationId) {
    const nowIso = utcIso();
    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
        if (!row) throw new Error(`Message '${messageId}' not found.`);

        db.prepare(
          `UPDATE messages
           SET delivery_mode = 'dispatch',
               dispatched_conversation_id = ?,
               to_conversation_id = ?,
               status = CASE WHEN status = 'acked' THEN 'acked' ELSE 'delivered' END,
               delivered_to_conversation_id = COALESCE(delivered_to_conversation_id, ?),
               delivered_at = COALESCE(delivered_at, ?)
           WHERE id = ?`,
        ).run(dispatchedConversationId, dispatchedConversationId, dispatchedConversationId, nowIso, messageId);

        this._audit(db, 'dispatched', {
          fromProjectId: row.from_project_id,
          toProjectId: row.to_project_id,
          messageId,
          detail: `dispatched_conversation_id=${dispatchedConversationId}`,
        });
        return plainRow(db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId));
      });
    } finally {
      db.close();
    }
  }

  ackMessages(messageIds, conversationId = null) {
    const cleanIds = (messageIds || []).map((id) => String(id || '').trim()).filter(Boolean);
    if (cleanIds.length === 0) {
      throw new Error('Provide at least one message ID to acknowledge.');
    }
    const nowIso = utcIso();
    const acker = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;

    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        const updated = [];
        for (const mid of cleanIds) {
          const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
          if (!row) continue;
          db.prepare(
            `UPDATE messages
             SET status = 'acked',
                 acked_by_conversation_id = COALESCE(?, acked_by_conversation_id),
                 acked_at = COALESCE(acked_at, ?)
             WHERE id = ?`,
          ).run(acker, nowIso, mid);
          this._audit(db, 'acked', {
            fromProjectId: row.from_project_id,
            toProjectId: row.to_project_id,
            messageId: mid,
            detail: `acked_by=${acker || '-'}`,
          });
          const after = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
          if (after) updated.push(plainRow(after));
        }
        return updated;
      });
    } finally {
      db.close();
    }
  }

  deleteMessages(messageIds) {
    const cleanIds = (messageIds || []).map((id) => String(id || '').trim()).filter(Boolean);
    if (cleanIds.length === 0) return 0;
    const placeholders = cleanIds.map(() => '?').join(',');
    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        db.prepare(`DELETE FROM audit_log WHERE message_id IN (${placeholders})`).run(...cleanIds);
        const info = db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...cleanIds);
        return Number(info.changes || 0);
      });
    } finally {
      db.close();
    }
  }

  deleteConversation(conversationId) {
    const cid = String(conversationId || '').trim();
    if (!cid) return 0;
    const db = this._connect();
    try {
      return this._withImmediateTx(db, () => {
        const info = db.prepare('DELETE FROM conversations WHERE conversation_id = ?').run(cid);
        return Number(info.changes || 0);
      });
    } finally {
      db.close();
    }
  }

  listProjectsSummary() {
    const projects = loadProjects(this.projects_dir);
    const nowIso = utcIso();
    const db = this._connect();
    try {
      this._withImmediateTx(db, () => {
        this._expireStale(db, nowIso);
      });

      const unreadRows = db.prepare(
        "SELECT to_project_id, COUNT(*) AS cnt FROM messages WHERE status = 'unread' GROUP BY to_project_id",
      ).all();
      const unreadMap = new Map(unreadRows.map((r) => [r.to_project_id, Number(r.cnt)]));

      const convRows = db.prepare(
        'SELECT conversation_id, project_id, alias, title, last_seen_at FROM conversations ORDER BY last_seen_at DESC',
      ).all();
      /** @type {Map<string, Array<Record<string, any>>>} */
      const convsByProj = new Map();
      for (const r of convRows) {
        const list = convsByProj.get(r.project_id) || [];
        list.push({
          conversation_id: r.conversation_id,
          alias: r.alias,
          title: r.title,
          last_seen_at: r.last_seen_at,
        });
        convsByProj.set(r.project_id, list);
      }

      return projects.map((p) => {
        const convs = convsByProj.get(p.id) || [];
        return {
          id: p.id,
          name: p.name,
          unread_count: unreadMap.get(p.id) || 0,
          aliases: convs.filter((c) => c.alias).map((c) => ({ alias: c.alias, conversation_id: c.conversation_id })),
          recent_conversations: convs.slice(0, 5),
          resource_count: p.raw_resources.length,
        };
      });
    } finally {
      db.close();
    }
  }

  getStatus(auditLimit = 15) {
    const policy = this.getPolicy();
    const nowIso = utcIso();
    const lim = Math.max(1, Math.min(Number(auditLimit) || 15, 100));
    const db = this._connect();
    try {
      this._withImmediateTx(db, () => {
        this._expireStale(db, nowIso);
      });

      const countsRows = db.prepare('SELECT status, COUNT(*) AS cnt FROM messages GROUP BY status').all();
      const messageCounts = Object.fromEntries(countsRows.map((r) => [r.status, Number(r.cnt)]));
      const unreadProj = db.prepare(
        `SELECT to_project_id, to_project_name, COUNT(*) AS unread_count
         FROM messages WHERE status = 'unread'
         GROUP BY to_project_id, to_project_name ORDER BY unread_count DESC`,
      ).all().map(plainRow);
      const aliases = db.prepare(
        `SELECT alias, conversation_id, project_id, project_name, last_seen_at
         FROM conversations WHERE alias IS NOT NULL AND alias != '' ORDER BY alias ASC`,
      ).all().map(plainRow);
      const audits = db.prepare(
        'SELECT id, ts, event, from_project_id, to_project_id, message_id, detail FROM audit_log ORDER BY id DESC LIMIT ?',
      ).all(lim).map(plainRow);

      return {
        state_dir: this.state_dir,
        db_path: this.db_path,
        projects_dir: this.projects_dir,
        message_counts: messageCounts,
        unread_by_project: unreadProj,
        aliases,
        policy,
        ls_env_available: Boolean(
          String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
          String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
        ),
        recent_audit: audits,
      };
    } finally {
      db.close();
    }
  }
}

/**
 * Formats CLI dispatch command using current `bridge_cli.mjs` path.
 * @param {string} messageId
 * @param {string} model
 * @param {string | null} [title]
 * @returns {string}
 */
export function buildCliDispatchCommand(messageId, model, title = null) {
  const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge_cli.mjs');
  const quotedCli = cliPath.includes(' ') ? `"${cliPath}"` : cliPath;
  const parts = ['node', quotedCli, 'dispatch', messageId, '--model', model, '--yes'];
  if (title) {
    parts.push('--title', `"${String(title).replaceAll('"', '\\"')}"`);
  }
  return parts.join(' ');
}

/**
 * Dispatches a stored message into `to_project` via `ConversationService/CreateConversation`.
 */
export async function dispatchMessage(
  store,
  messageId,
  { model = null, title = null, timeout = DEFAULT_TIMEOUT, force = false } = {},
) {
  const msg = store.getMessage(messageId);
  if (!msg) {
    throw new Error(`Message '${messageId}' not found.`);
  }
  if (msg.dispatched_conversation_id && !force) {
    return {
      dispatched: true,
      already_dispatched: true,
      message_id: msg.id,
      dispatched_conversation_id: msg.dispatched_conversation_id,
      to_project_id: msg.to_project_id,
      to_project_name: msg.to_project_name,
    };
  }

  const policy = store.getPolicy();
  const pol = evaluatePolicy(
    policy,
    msg.from_project_id,
    msg.from_project_name,
    msg.to_project_id,
    msg.to_project_name,
    'dispatch',
  );
  if (!pol.allowed) {
    throw new BridgePolicyError(
      `Policy (${pol.effectiveAction}) blocked dispatch ${msg.from_project_name} -> ${msg.to_project_name}: ${pol.reason}`,
    );
  }

  const chosenModel = String(model || policy.dispatch_default_model || '').trim();
  if (!chosenModel) {
    throw new Error(
      'An explicit model is required for dispatch (pass model=... or set dispatch_default_model in policy.json).',
    );
  }

  const finalTitle = String(title || `[Bridge from ${msg.from_project_name}] ${msg.subject}`).trim().slice(0, 120);
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !token) {
    return {
      dispatched: false,
      needs_cli_fallback: true,
      message_id: msg.id,
      to_project_id: msg.to_project_id,
      to_project_name: msg.to_project_name,
      cli_command: buildCliDispatchCommand(msg.id, chosenModel, finalTitle),
      reason: 'ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not present in current process environment.',
    };
  }

  const maxHops = Number(policy.max_hops_per_thread ?? 4);
  const promptText = buildDispatchPrompt(msg, maxHops);
  const resp = await callConversationService(
    'CreateConversation',
    {
      projectId: msg.to_project_id,
      title: finalTitle,
      model: chosenModel,
      tags: ['project-bridge'],
      prompt: [{ text: promptText }],
    },
    timeout,
  );
  const conv = resp.conversation || resp;
  const newId = String(conv?.id || '').trim();
  if (!newId) {
    throw new Error(`CreateConversation did not return a conversation ID: ${JSON.stringify(resp)}`);
  }

  const updated = store.markDispatched(msg.id, newId);
  return {
    dispatched: true,
    already_dispatched: false,
    message_id: updated.id,
    dispatched_conversation_id: newId,
    to_project_id: updated.to_project_id,
    to_project_name: updated.to_project_name,
    title: finalTitle,
    model: chosenModel,
  };
}
