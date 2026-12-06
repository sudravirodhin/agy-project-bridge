# Runtime Limits & Concurrency Hazards
Sources: `scripts/{_bridge_utils,bridge_core,hook,install}.mjs`

## 1. Storage, Permissions & Non-Login `PATH`
- **Node minimum:** Requires Node.js `>= 22.5.0` for built-in `node:sqlite` (`DatabaseSync`, zero external packages).
- **Non-login shell `PATH`:** Antigravity MCP/hook subprocesses may launch outside `nvm`/`fnm` shell init where `node` is absent from system `PATH`. Local installs can run `node scripts/install.mjs --pin-node --yes` (or `--node <abs-path>`), while keeping repo `hooks.json` and `mcp_config.json` generic `"node"`.
- **POSIX modes:** `stateDir` (`~/.gemini/agy-project-bridge`) uses `0700`; `policy.json`, `bridge.db`, `-wal`, and `-shm` use `0600` (`_bridge_utils.mjs:170-203`).

## 2. Policy & Anti-Loop Defaults
| Control | Default | Source Ref |
|---|---|---|
| `max_hops_per_thread` | `4` | `_bridge_utils.mjs:27` |
| `max_messages_per_minute_per_source` | `10` | `_bridge_utils.mjs:28` |
| `max_body_bytes` | `16384` | `_bridge_utils.mjs:29` |
| `default_ttl_hours` | `168` | `_bridge_utils.mjs:30` |

## 3. Concurrency, Hook & Installer Rules
- **Atomic WAL claiming:** `claimUnreadMessages` (`bridge_core.mjs:579`) runs inside `BEGIN IMMEDIATE` transactions with `_withImmediateTx` retry/backoff to prevent double-claims across concurrent sessions.
- **No orphan messages on dispatch:** `mcp_server.mjs` validates `model || dispatch_default_model` before storing a `dispatch` message.
- **Fail-open hooks:** `hook.mjs` always exits `0` with `{}` on malformed stdin or store errors.
- **Provenance delimiter escaping:** `sanitizePeerText` (`_bridge_utils.mjs:600`) strips control chars and escapes `[CROSS-PROJECT PEER MESSAGE`, `<<<PEER_BODY_START>>>`, and `<<<PEER_BODY_END>>>`.
- **Zero `rm` / `unlink` installer:** `backupExistingDirSafely` (`install.mjs:116`) moves prior installs into `~/.gemini/config/plugins-backup/` via `renameSync` (with same-mount `EXDEV` fallback).
