#!/usr/bin/env python3
"""Lifecycle hook handler (SessionStart, PreInvocation, Stop) for agy-project-bridge."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Any, Dict

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bridge_core  # noqa: E402


def handle_hook_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    event = str(payload.get("hookEventName") or "").strip()
    conv_id = str(payload.get("conversationId") or "").strip()
    if not conv_id:
        return {}

    workspace_paths = payload.get("workspacePaths")
    cwd = payload.get("cwd")
    transcript_path = payload.get("transcriptPath")

    store = bridge_core.BridgeStore()
    proj_id, proj_name = bridge_core.resolve_project_from_workspaces(
        workspace_paths=workspace_paths if isinstance(workspace_paths, list) else None,
        cwd=str(cwd) if cwd else None,
        projects_dir=store.projects_dir,
        env_project_id=os.environ.get("ANTIGRAVITY_PROJECT_ID"),
    )

    store.upsert_conversation(
        conversation_id=conv_id,
        project_id=proj_id,
        project_name=proj_name,
        cwd=str(cwd) if cwd else None,
        workspace_paths=workspace_paths if isinstance(workspace_paths, list) else None,
        transcript_path=str(transcript_path) if transcript_path else None,
    )

    max_hops = int(store.get_policy().get("max_hops_per_thread", 4))

    if event in ("SessionStart", "PreInvocation"):
        claimed = store.claim_unread_messages(
            conversation_id=conv_id,
            project_id=proj_id,
            direct_only=False,
        )
        if not claimed:
            return {}
        text = bridge_core.format_provenance_bundle(claimed, max_hops=max_hops)
        return {
            "injectSteps": [
                {
                    "systemMessage": {
                        "systemMessage": text,
                    }
                }
            ]
        }

    if event == "Stop":
        term_reason = str(payload.get("terminationReason") or "").strip()
        continuation_active = bool(payload.get("continuationActive", False))
        if term_reason != "NO_TOOL_CALL" or continuation_active:
            return {}
        claimed = store.claim_unread_messages(
            conversation_id=conv_id,
            project_id=proj_id,
            direct_only=True,
        )
        if not claimed:
            return {}
        text = bridge_core.format_provenance_bundle(claimed, max_hops=max_hops)
        return {
            "decision": "continue",
            "reason": text,
        }

    return {}


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            payload = {}
        result = handle_hook_payload(payload)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    except Exception as exc:
        if os.environ.get("AGY_BRIDGE_DEBUG") == "1":
            sys.stderr.write(f"[agy-project-bridge-hook] fail-open on error: {exc}\n")
        sys.stdout.write("{}\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
