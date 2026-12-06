# AGENTS.md — agy-project-bridge

Zero-dependency Node.js ESM (`>= 22.5.0`, built-in `node:sqlite`) Antigravity plugin providing a SQLite WAL cross-project mailbox, stdio MCP server (`bridge`), lifecycle hooks, and policy-gated `CreateConversation` dispatch.

---

## 1. Token-Efficiency & Reuse Rules (PRIORITY #1)

1. **Read `.cache/` FIRST**: Open `.cache/codebase_index.md` and `.cache/runtime_limits.md` before editing mailbox, policy, hook, MCP, or installer modules.
2. **Scope searches strictly**: Search inside `scripts/`, `skills/`, `tools/`, `tests/`, and `.cache/`. `.ignore` excludes SQLite DBs, logs, and dependencies.
3. **Read targeted line ranges**: Use `sym:Line` slices from `.cache/codebase_index.md` instead of loading `bridge_core.mjs` or `_bridge_utils.mjs` whole.
4. **Reuse Before Creating**: Check **Shared Helpers** (`scripts/_bridge_utils.mjs`, `scripts/bridge_core.mjs`) before adding filesystem, policy, binary-lookup, provenance, or RPC utilities.
5. **Batch parallel calls**: Group independent searches, reads, and edits cleanly; never repeat unchanged reads.
6. **Refresh cache after source edits**: Run `node tools/refresh_cache.mjs` (or `npm run cache:refresh`). Update `.cache/runtime_limits.md` if schema, permissions, or policy defaults change.

## 2. Cache Index

| Cache File | Purpose | Open When |
|---|---|---|
| `.cache/codebase_index.md` | Module map, exports (`sym:Line`), **Shared Helpers**, **Duplicate Radar** | **Start of every code/audit task** |
| `.cache/runtime_limits.md` | `0700`/`0600` perms, WAL tx rules, anti-loop caps, non-login `--pin-node` hazard | Before editing DB, hooks, policy, MCP, or installer |

## 3. Build, Verify & Constraints

- **Verify**: `node --test tests/*.test.mjs`, `agy plugin validate .` (repo source), and `agy plugin validate --strict ~/.gemini/config/plugins/agy-project-bridge` (installed bundle)
- **Hard Constraints**:
  - Zero external npm dependencies; built-in `node:sqlite` requires Node.js `>= 22.5.0`.
  - Keep committed `mcp_config.json` and `hooks.json` generic (`"node"`), with server key `"bridge"`; use `install.mjs --pin-node` only for local non-login `nvm`/`fnm` environments.
  - Never use `rm` / `unlink` in `scripts/install.mjs` — back up superseded installs cleanly into `backupRoot`.
  - Never commit AI watermarks, private paths, or company-specific strings.
