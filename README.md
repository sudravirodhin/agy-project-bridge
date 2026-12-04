# `agy-project-bridge`

Cross-platform, zero-dependency Python 3 Antigravity plugin for structured,
policy-gated communication between isolated Antigravity projects.

## Features (Phase 1)

- **Shared SQLite WAL Mailbox (`~/.gemini/agy-project-bridge/bridge.db`):**
  Atomic message claiming (`0600` on POSIX), thread & hop tracking, TTL
  expiration, conversation alias registry, and audit log.
- **Global Stdio MCP Server (`mcp_config.json`):** Exposes 7 typed tools
  (`bridge_list_projects`, `bridge_register_alias`, `bridge_send`,
  `bridge_inbox`, `bridge_ack`, `bridge_dispatch`, `bridge_status`) across all
  projects with zero external dependencies and zero `20k` rules-budget cost.
- **Auto-Inject Lifecycle Hooks (`hooks.json`):**
  - `SessionStart` & `PreInvocation`: Deterministically resolves the active
    project from `workspacePaths` / `ANTIGRAVITY_PROJECT_ID`, atomically claims
    unread project and direct messages, and injects them with explicit
    peer-provenance framing (`{}` when empty).
  - `Stop`: Fires only when `terminationReason == "NO_TOOL_CALL"` and
    `continuationActive` is false, waking the turn at most once for unread
    direct messages (`to_conversation_id == conversationId`) that arrived
    mid-turn.
- **On-Demand Active Dispatch (`CreateConversation`):** Launches a fresh
  tagged conversation in any permitted target project via
  `product.v1.ConversationService/CreateConversation`.
- **Policy & Anti-Loop Guardrails (`~/.gemini/agy-project-bridge/policy.json`):**
  - Precedence: `route_rules` (`from -> to`) > strictest of
    `project_rules[from].outbound` and `project_rules[to].inbound`
    (`deny > inbox_only > allow`) > `default_action`.
  - Enforces `max_hops_per_thread` (`4`),
    `max_messages_per_minute_per_source` (`10`), `max_body_bytes` (`16384`),
    and `default_ttl_hours` (`168`).

## Installation

### Option 1 — Cross-Platform Installer (Recommended — Required on Windows)

`mcp_config.json` and `hooks.json` in the repository invoke `python3`. On Windows (where `python` is standard and `python3` is typically absent), running `install.py --yes` adapts both files to `python` automatically, backs up any prior install without `rm`, initializes `policy.json` and `bridge.db`, and runs `agy plugin validate --strict`.

```bash
git clone https://github.com/sudravirodhin/agy-project-bridge.git
cd agy-project-bridge

# Preview plan (dry-run by default)
python3 scripts/install.py    # or: python scripts/install.py (Windows)

# Install plugin + initialize ~/.gemini/agy-project-bridge/
python3 scripts/install.py --yes    # or: python scripts/install.py --yes (Windows)
```

### Option 2 — Direct `agy plugin install` (Linux / macOS with `python3` on `PATH`)

```bash
agy plugin install https://github.com/sudravirodhin/agy-project-bridge
```

> After installing via Option 2, the first MCP call or hook execution initializes `~/.gemini/agy-project-bridge/` (`policy.json` and `bridge.db`) automatically, or you can run `python3 ~/.gemini/config/plugins/agy-project-bridge/scripts/bridge_cli.py doctor` to verify immediately.

`install.py --yes` steps:
1. Backs up any prior installation at `~/.gemini/config/plugins/agy-project-bridge`
   to `~/.gemini/config/plugins-backup/` (never deletes with `rm`).
2. Copies plugin files into `~/.gemini/config/plugins/agy-project-bridge/`.
3. Adapts `mcp_config.json` and `hooks.json` to `python3` (POSIX) or `python`
   (Windows), or an explicit `--python` executable.
4. Initializes `~/.gemini/agy-project-bridge/` (`0700`), `policy.json` (`0600`,
   preserving existing rules), and `bridge.db` (`0600`).
5. Runs `agy plugin validate --strict` if `agy` is available.

## Policy Configuration (`~/.gemini/agy-project-bridge/policy.json`)

By default, `route_rules` initializes as `[]` (`default_action: "allow"`). You can add optional directional overrides like the example below:

```json
{
  "version": 1,
  "default_action": "allow",
  "max_hops_per_thread": 4,
  "max_messages_per_minute_per_source": 10,
  "max_body_bytes": 16384,
  "default_ttl_hours": 168,
  "dispatch_default_model": "",
  "project_rules": {},
  "route_rules": [
    {
      "from": "Customer Support",
      "to": "Production Infra",
      "action": "inbox_only",
      "reason": "Untrusted support input may leave inbox notes but cannot auto-dispatch into infra"
    }
  ]
}
```

- `action` values:
  - `"allow"`: permits `bridge_send` (inbox) and `bridge_dispatch` (new thread).
  - `"inbox_only"`: permits `bridge_send` only; blocks `bridge_dispatch`.
  - `"deny"`: blocks both `bridge_send` and `bridge_dispatch`.
- `project_rules` entries map a project name or UUID to `{"outbound": "...", "inbound": "..."}`.

## Diagnostics & Tests

```bash
python3 -m unittest discover -s tests -v
python3 scripts/bridge_cli.py doctor
agy plugin validate --strict .
```

## Phase 2 Roadmap (Active Idle-Thread Wake-Up)

Once Phase 1 is verified, Phase 2 tests whether a user-enabled Sidecar running
`agentapi send-message --as-user` (vs. headless `agy --resume <id> --project <proj> -p`)
can wake an idle pinned thread across project boundaries, enabling opt-in
active wake-up without spawning new conversations.

---

## Development Methodology & AI Disclosure

> **Disclosure — AI-Assisted Development:**  
> AI / LLMs were used in the development of this tool. I'm a developer by trade and worked on this with an LLM in my free time alongside testing and polish. Included here for transparency — the full skill definition, scripts, hooks, MCP server, and tests are open to inspect.
