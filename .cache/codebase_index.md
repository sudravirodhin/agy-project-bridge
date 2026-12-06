# Codebase Index
Auto-generated map of `7` source files (3,005 LOC). Read target `sym:Line` slices instead of whole files; reuse **Shared Helpers** before adding new utilities.

## 1. Shared Helpers & Canonical Utilities
- `scripts/_bridge_utils.mjs` (780L): `DEFAULT_TIMEOUT:10`, `DEFAULT_STATE_DIR:11`, `DEFAULT_PROJECTS_DIR:12`, `DEFAULT_PROJECT_ID:13`, `DEFAULT_PROJECT_NAME:14`, `VALID_ACTIONS:16`, `ACTION_SEVERITY:17`, `VALID_PRIORITIES:18`, `ALIAS_RE:19`, `DEFAULT_POLICY:24`, `BridgePolicyError:39`, `utcIso:54`, `expandAbs:63`, `normalizeFsPath:79`, `getStateDir:151`, `getProjectsDir:161`, `ensureDir0700:170`, `ensureFile0600:185`, `ensureDbPermissions:199`, `loadProjects:209` *(+14)*
- `scripts/bridge_core.mjs` (995L): `plainRow:140`, `BridgeStore:147`, `buildCliDispatchCommand:895`, `dispatchMessage:908`

## 2. Duplicate Symbol Radar (Consolidation Candidates)
- *(no non-lifecycle cross-module symbol duplicates detected)*

## 3. Module Map
- `scripts/_bridge_utils.mjs` (780L): `DEFAULT_TIMEOUT:10`, `DEFAULT_STATE_DIR:11`, `DEFAULT_PROJECTS_DIR:12`, `DEFAULT_PROJECT_ID:13`, `DEFAULT_PROJECT_NAME:14`, `VALID_ACTIONS:16`, `ACTION_SEVERITY:17`, `VALID_PRIORITIES:18`, `ALIAS_RE:19`, `DEFAULT_POLICY:24`, `BridgePolicyError:39`, `utcIso:54`, `expandAbs:63`, `normalizeFsPath:79`, `getStateDir:151`, `getProjectsDir:161`, `ensureDir0700:170`, `ensureFile0600:185`, `ensureDbPermissions:199`, `loadProjects:209` *(+14)*
- `scripts/bridge_cli.mjs` (355L): `parseCliArgs:24`, `makeStore:69`, `cmdProjects:76`, `cmdAlias:90`, `cmdSend:102`, `cmdInbox:121`, `cmdAck:145`, `cmdDispatch:152`, `cmdDoctor:199`, `main:276`
- `scripts/bridge_core.mjs` (995L): `plainRow:140`, `BridgeStore:147`, `buildCliDispatchCommand:895`, `dispatchMessage:908`
- `scripts/hook.mjs` (118L): `handleHookPayload:21`, `main:99`
- `scripts/install.mjs` (349L): `PLUGIN_ID:18`, `quoteNodeCommand:28`, `adaptMcpConfig:41`, `adaptHooksConfig:56`, `collectSourceFiles:78`, `formatUtcTimestamp:103`, `uniqueBackupDir:107`, `moveDirContentsSafely:123`, `backupExistingDirSafely:149`, `installPlugin:191`, `main:291`
- `scripts/mcp_server.mjs` (337L): `SERVER_NAME:16`, `SERVER_VERSION:17`, `DEFAULT_PROTOCOL_VERSION:18`, `SUPPORTED_PROTOCOL_VERSIONS:19`, `TOOLS:21`, `errorResponse:128`, `UnknownToolError:136`, `handleToolCall:144`, `processRequest:225`, `main:299`
- `tools/refresh_cache.mjs` (71L): `resolveGenerator:14`
