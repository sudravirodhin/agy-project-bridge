#!/usr/bin/env python3
"""Zero-dependency Python 3 stdio JSON-RPC 2.0 MCP server for agy-project-bridge."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bridge_core  # noqa: E402

SERVER_NAME = "agy-project-bridge"
SERVER_VERSION = "0.1.0"
DEFAULT_PROTOCOL_VERSION = "2024-11-05"
SUPPORTED_PROTOCOL_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18"}


def _debug(msg: str) -> None:
    if os.environ.get("AGY_BRIDGE_DEBUG") == "1":
        sys.stderr.write(f"[agy-project-bridge-mcp] {msg}\n")
        sys.stderr.flush()


TOOLS: List[Dict[str, Any]] = [
    {
        "name": "bridge_list_projects",
        "description": "List Antigravity projects, registered conversation aliases, recent conversations, unread counts, and active policy.",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_register_alias",
        "description": "Bind a short lowercase alias (e.g. infra-lead) to a conversation_id so other projects can address it directly.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversation_id": {"type": "string", "description": "Conversation ID to bind."},
                "alias": {"type": "string", "description": "Lowercase alias (a-z, 0-9, ., _, -)."},
                "project": {"type": "string", "description": "Optional project name or UUID."},
                "title": {"type": "string", "description": "Optional descriptive title."},
            },
            "required": ["conversation_id", "alias"],
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_send",
        "description": "Queue a cross-project message or reply to a target project, alias, or conversation_id.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to_project": {"type": "string", "description": "Target project name or UUID (optional if to_alias or reply_to is provided)."},
                "to_conversation_id": {"type": "string", "description": "Optional target conversation ID for direct delivery."},
                "to_alias": {"type": "string", "description": "Optional registered alias of target conversation."},
                "subject": {"type": "string", "description": "Short message subject (optional if reply_to is set)."},
                "body": {"type": "string", "description": "Message body (max policy max_body_bytes)."},
                "from_project": {"type": "string", "description": "Optional sender project name or UUID."},
                "from_conversation_id": {"type": "string", "description": "Caller conversation ID for thread replies and rate accounting."},
                "reply_to": {"type": "string", "description": "Optional parent message ID being replied to."},
                "priority": {"type": "string", "enum": ["low", "normal", "urgent"], "default": "normal"},
                "ttl_hours": {"type": "number", "description": "Optional message TTL in hours."},
            },
            "required": ["body"],
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_inbox",
        "description": "Read cross-project mailbox messages filtered by project, conversation_id, thread_id, or status.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "Optional project name or UUID filter."},
                "conversation_id": {"type": "string", "description": "Optional conversation ID filter."},
                "status": {"type": "string", "enum": ["unread", "delivered", "acked", "expired", "all"], "default": "unread"},
                "thread_id": {"type": "string", "description": "Optional thread ID filter."},
                "limit": {"type": "integer", "default": 20},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_ack",
        "description": "Acknowledge handled cross-project message ID(s).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "message_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "description": "Message IDs to mark acked.",
                },
                "conversation_id": {"type": "string", "description": "Optional acknowledging conversation ID."},
            },
            "required": ["message_ids"],
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_dispatch",
        "description": "Store a cross-project handoff message and spawn a fresh conversation in to_project via CreateConversation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to_project": {"type": "string", "description": "Target project name or UUID."},
                "subject": {"type": "string", "description": "Task handoff subject."},
                "body": {"type": "string", "description": "Task handoff details and instructions."},
                "model": {"type": "string", "description": "Explicit model tier or ID (or policy dispatch_default_model)."},
                "title": {"type": "string", "description": "Optional custom title for the spawned conversation."},
                "from_project": {"type": "string", "description": "Optional sender project name or UUID."},
                "from_conversation_id": {"type": "string", "description": "Caller conversation ID."},
                "priority": {"type": "string", "enum": ["low", "normal", "urgent"], "default": "normal"},
            },
            "required": ["to_project", "subject", "body"],
            "additionalProperties": False,
        },
    },
    {
        "name": "bridge_status",
        "description": "Inspect agy-project-bridge store paths, policy summary, unread counts, aliases, and recent audit log.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "audit_limit": {"type": "integer", "default": 15},
            },
            "additionalProperties": False,
        },
    },
]


def _handle_tool_call(store: bridge_core.BridgeStore, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    if name == "bridge_list_projects":
        return {
            "projects": store.list_projects_summary(),
            "policy": store.get_policy(),
        }
    if name == "bridge_register_alias":
        return store.register_alias(
            conversation_id=str(args.get("conversation_id", "")),
            alias=str(args.get("alias", "")),
            project=args.get("project"),
            title=args.get("title"),
        )
    if name == "bridge_send":
        return store.send_message(
            to_project=args.get("to_project"),
            subject=str(args.get("subject", "")),
            body=str(args.get("body", "")),
            from_project=args.get("from_project"),
            from_conversation_id=args.get("from_conversation_id"),
            to_conversation_id=args.get("to_conversation_id"),
            to_alias=args.get("to_alias"),
            reply_to=args.get("reply_to"),
            priority=str(args.get("priority", "normal")),
            ttl_hours=args.get("ttl_hours"),
            delivery_mode="inbox",
        )
    if name == "bridge_inbox":
        msgs = store.list_inbox(
            project=args.get("project"),
            conversation_id=args.get("conversation_id"),
            status=str(args.get("status", "unread")),
            thread_id=args.get("thread_id"),
            limit=int(args.get("limit", 20)),
        )
        return {"count": len(msgs), "messages": msgs}
    if name == "bridge_ack":
        acked = store.ack_messages(
            message_ids=list(args.get("message_ids") or []),
            conversation_id=args.get("conversation_id"),
        )
        return {"acked_count": len(acked), "messages": acked}
    if name == "bridge_dispatch":
        chosen_model = str(args.get("model") or store.get_policy().get("dispatch_default_model") or "").strip()
        if not chosen_model:
            raise ValueError(
                "An explicit model is required for dispatch (pass model=... or set dispatch_default_model in policy.json)."
            )
        has_ls = bool(
            os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip()
            and os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "").strip()
        )
        mode = "dispatch" if has_ls else "dispatch_queued"
        msg = store.send_message(
            to_project=args.get("to_project"),
            subject=str(args.get("subject", "")),
            body=str(args.get("body", "")),
            from_project=args.get("from_project"),
            from_conversation_id=args.get("from_conversation_id"),
            priority=str(args.get("priority", "normal")),
            delivery_mode=mode,
        )
        return bridge_core.dispatch_message(
            store,
            msg["id"],
            model=chosen_model,
            title=args.get("title"),
        )
    if name == "bridge_status":
        return store.get_status(audit_limit=int(args.get("audit_limit", 15)))
    raise KeyError(f"Unknown tool: {name}")


def _write_json(obj: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _error_response(req_id: Any, code: int, message: str) -> Dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": code, "message": message},
    }


def process_request(store: bridge_core.BridgeStore, req: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") or {}

    if not isinstance(method, str):
        return _error_response(req_id, -32600, "Invalid Request: missing method") if req_id is not None else None

    # Notifications have no id and expect no response.
    if req_id is None:
        return None

    if method == "initialize":
        client_proto = str(params.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION)
        proto = client_proto if client_proto in SUPPORTED_PROTOCOL_VERSIONS else DEFAULT_PROTOCOL_VERSION
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tool_name = params.get("name")
        arguments = params.get("arguments") or {}
        if not isinstance(tool_name, str) or not isinstance(arguments, dict):
            return _error_response(req_id, -32602, "Invalid params for tools/call")
        try:
            payload = _handle_tool_call(store, tool_name, arguments)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload, indent=2, ensure_ascii=False)}],
                    "isError": False,
                },
            }
        except KeyError as exc:
            return _error_response(req_id, -32602, str(exc))
        except (bridge_core.BridgePolicyError, ValueError, RuntimeError) as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"Error: {exc}"}],
                    "isError": True,
                },
            }

    return _error_response(req_id, -32601, f"Method not found: {method}")


def main() -> int:
    store = bridge_core.BridgeStore()
    _debug(f"started with state_dir={store.state_dir}")

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError as exc:
            _write_json(_error_response(None, -32700, f"Parse error: {exc}"))
            continue
        if not isinstance(req, dict):
            _write_json(_error_response(None, -32600, "Invalid Request: expected JSON object"))
            continue
        resp = process_request(store, req)
        if resp is not None:
            _write_json(resp)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
