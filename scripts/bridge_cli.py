#!/usr/bin/env python3
"""Operator & fallback CLI for agy-project-bridge."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bridge_core  # noqa: E402


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass


def _print_json(data: Any) -> None:
    print(json.dumps(data, indent=2, ensure_ascii=False))


def _make_store(args: argparse.Namespace) -> bridge_core.BridgeStore:
    sdir = Path(args.state_dir) if getattr(args, "state_dir", None) else None
    pdir = Path(args.projects_dir) if getattr(args, "projects_dir", None) else None
    return bridge_core.BridgeStore(state_dir=sdir, projects_dir=pdir)


def cmd_projects(args: argparse.Namespace) -> None:
    store = _make_store(args)
    summary = store.list_projects_summary()
    if args.json:
        _print_json(summary)
        return
    print(f"Found {len(summary)} project(s):\n")
    for p in summary:
        aliases = ", ".join(f"{a['alias']}={a['conversation_id'][:8]}" for a in p["aliases"]) or "-"
        print(f"  {p['name']:28s} | id={p['id']} | unread={p['unread_count']} | aliases={aliases}")


def cmd_alias(args: argparse.Namespace) -> None:
    store = _make_store(args)
    res = store.register_alias(
        conversation_id=args.conversation_id,
        alias=args.alias,
        project=args.project,
        title=args.title,
    )
    _print_json(res)


def cmd_send(args: argparse.Namespace) -> None:
    store = _make_store(args)
    msg = store.send_message(
        to_project=args.to_project,
        subject=args.subject or "",
        body=args.body,
        from_project=args.from_project,
        from_conversation_id=args.from_conversation_id or "",
        to_conversation_id=args.to_conversation_id,
        to_alias=args.to_alias,
        reply_to=args.reply_to,
        priority=args.priority,
        ttl_hours=args.ttl_hours,
        delivery_mode="inbox",
    )
    _print_json(msg)


def cmd_inbox(args: argparse.Namespace) -> None:
    store = _make_store(args)
    msgs = store.list_inbox(
        project=args.project,
        conversation_id=args.conversation_id,
        status=args.status,
        thread_id=args.thread_id,
        limit=args.limit,
    )
    if args.json:
        _print_json(msgs)
        return
    print(f"Messages ({len(msgs)}, status={args.status}):\n")
    for m in msgs:
        target = m.get("to_alias") or m.get("to_conversation_id") or "(project-inbox)"
        print(
            f"  {m['id']} | {m['status']:9s} | {m['priority']:6s} | hop={m['hop_count']} | "
            f"{m['from_project_name']} -> {m['to_project_name']} [{target}] | {m['subject']}"
        )


def cmd_ack(args: argparse.Namespace) -> None:
    store = _make_store(args)
    res = store.ack_messages(args.message_ids, conversation_id=args.conversation_id)
    _print_json({"acked_count": len(res), "messages": res})


def cmd_dispatch(args: argparse.Namespace) -> None:
    store = _make_store(args)
    msg = store.get_message(args.message_id)
    if msg is None:
        raise ValueError(f"Message {args.message_id!r} not found.")
    policy = store.get_policy()
    chosen_model = (args.model or policy.get("dispatch_default_model") or "").strip()
    if not args.yes:
        allowed, act, reason = bridge_core.evaluate_policy(
            policy,
            msg["from_project_id"],
            msg["from_project_name"],
            msg["to_project_id"],
            msg["to_project_name"],
            delivery_mode="dispatch",
        )
        _print_json(
            {
                "dry_run": True,
                "message_id": msg["id"],
                "from_project": msg["from_project_name"],
                "to_project": msg["to_project_name"],
                "subject": msg["subject"],
                "model": chosen_model or "<required: pass --model>",
                "policy_allowed": allowed,
                "policy_action": act,
                "policy_reason": reason,
            }
        )
        return
    res = bridge_core.dispatch_message(
        store,
        args.message_id,
        model=chosen_model,
        title=args.title,
        timeout=args.timeout,
        force=args.force,
    )
    _print_json(res)


def cmd_policy(args: argparse.Namespace) -> None:
    store = _make_store(args)
    _print_json(store.get_policy())


def cmd_audit(args: argparse.Namespace) -> None:
    store = _make_store(args)
    status = store.get_status(audit_limit=args.limit)
    _print_json(status["recent_audit"])


def cmd_delete_message(args: argparse.Namespace) -> None:
    store = _make_store(args)
    if not args.yes:
        print(f"Dry run (pass --yes to delete messages): {args.message_ids}")
        return
    deleted = store.delete_messages(args.message_ids)
    _print_json({"deleted_messages": deleted})


def cmd_delete_conversation(args: argparse.Namespace) -> None:
    store = _make_store(args)
    if not args.yes:
        print(f"Dry run (pass --yes to unregister conversation): {args.conversation_id}")
        return
    deleted = store.delete_conversation(args.conversation_id)
    _print_json({"deleted_conversations": deleted})


def _find_agy_bin() -> Optional[str]:
    found = shutil.which("agy")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("agy.exe" if os.name == "nt" else "agy")
    return str(candidate) if candidate.is_file() else None


def cmd_doctor(args: argparse.Namespace) -> None:
    store = _make_store(args)
    status = store.get_status(audit_limit=5)
    projects = bridge_core.load_projects(store.projects_dir)
    sigs: Dict[Tuple[str, ...], List[str]] = {}
    for p in projects:
        sig = tuple(sorted(p["resources"]))
        sigs.setdefault(sig, []).append(p["name"])
    collisions = [names for names in sigs.values() if len(names) > 1]

    plugin_root = Path(__file__).resolve().parent.parent
    agy_bin = _find_agy_bin()
    validate_res: Dict[str, Any] = {"ran": False}
    if agy_bin and (plugin_root / "plugin.json").is_file():
        proc = subprocess.run(
            [agy_bin, "plugin", "validate", "--strict", "--json", str(plugin_root)],
            capture_output=True,
            text=True,
            check=False,
        )
        validate_res = {
            "ran": True,
            "exit_code": proc.returncode,
            "stdout": proc.stdout.strip(),
            "stderr": proc.stderr.strip(),
        }

    report = {
        "python_version": sys.version.split()[0],
        "plugin_root": str(plugin_root),
        "state_dir": status["state_dir"],
        "db_path": status["db_path"],
        "state_dir_mode": oct(os.stat(status["state_dir"]).st_mode & 0o777) if os.name != "nt" else "windows",
        "db_mode": oct(os.stat(status["db_path"]).st_mode & 0o777) if os.name != "nt" else "windows",
        "projects_loaded": len(projects),
        "workspace_signature_collisions": collisions,
        "message_counts": status["message_counts"],
        "ls_env_available": status["ls_env_available"],
        "plugin_validate": validate_res,
    }
    _print_json(report)


def main() -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="Manage agy-project-bridge cross-project mailbox and policy.")
    parser.add_argument("--state-dir", default=None, help="Override bridge state dir (default ~/.gemini/agy-project-bridge)")
    parser.add_argument("--projects-dir", default=None, help="Override Antigravity projects dir")
    sub = parser.add_subparsers(dest="command", required=True)

    p_proj = sub.add_parser("projects", help="List projects and registered aliases")
    p_proj.add_argument("--json", action="store_true", help="Print raw JSON")
    p_proj.set_defaults(func=cmd_projects)

    p_alias = sub.add_parser("alias", help="Register an alias for a conversation")
    p_alias.add_argument("conversation_id")
    p_alias.add_argument("alias")
    p_alias.add_argument("--project", default=None)
    p_alias.add_argument("--title", default=None)
    p_alias.set_defaults(func=cmd_alias)

    p_send = sub.add_parser("send", help="Send a cross-project message")
    p_send.add_argument("--to-project", default=None)
    p_send.add_argument("--to-conversation-id", default=None)
    p_send.add_argument("--to-alias", default=None)
    p_send.add_argument("--from-project", default=None)
    p_send.add_argument("--from-conversation-id", default=None)
    p_send.add_argument("--reply-to", default=None)
    p_send.add_argument("--subject", default=None)
    p_send.add_argument("--body", required=True)
    p_send.add_argument("--priority", default="normal", choices=["low", "normal", "urgent"])
    p_send.add_argument("--ttl-hours", type=float, default=None)
    p_send.set_defaults(func=cmd_send)

    p_in = sub.add_parser("inbox", help="Inspect mailbox messages")
    p_in.add_argument("--project", default=None)
    p_in.add_argument("--conversation-id", default=None)
    p_in.add_argument("--thread-id", default=None)
    p_in.add_argument("--status", default="unread", choices=["unread", "delivered", "acked", "expired", "all"])
    p_in.add_argument("--limit", type=int, default=20)
    p_in.add_argument("--json", action="store_true", help="Print raw JSON")
    p_in.set_defaults(func=cmd_inbox)

    p_ack = sub.add_parser("ack", help="Acknowledge message IDs")
    p_ack.add_argument("message_ids", nargs="+")
    p_ack.add_argument("--conversation-id", default=None)
    p_ack.set_defaults(func=cmd_ack)

    p_disp = sub.add_parser("dispatch", help="Spawn a target conversation for a message (dry-run unless --yes)")
    p_disp.add_argument("message_id")
    p_disp.add_argument("--model", default=None)
    p_disp.add_argument("--title", default=None)
    p_disp.add_argument("--timeout", type=int, default=60)
    p_disp.add_argument("--force", action="store_true")
    p_disp.add_argument("--yes", action="store_true")
    p_disp.set_defaults(func=cmd_dispatch)

    p_pol = sub.add_parser("policy", help="Print effective policy.json")
    p_pol.set_defaults(func=cmd_policy)

    p_aud = sub.add_parser("audit", help="Print recent audit log entries")
    p_aud.add_argument("--limit", type=int, default=20)
    p_aud.set_defaults(func=cmd_audit)

    p_del_msg = sub.add_parser("delete-message", help="Delete specific message IDs (dry-run unless --yes)")
    p_del_msg.add_argument("message_ids", nargs="+")
    p_del_msg.add_argument("--yes", action="store_true")
    p_del_msg.set_defaults(func=cmd_delete_message)

    p_del_conv = sub.add_parser("delete-conversation", help="Unregister a conversation row (dry-run unless --yes)")
    p_del_conv.add_argument("conversation_id")
    p_del_conv.add_argument("--yes", action="store_true")
    p_del_conv.set_defaults(func=cmd_delete_conversation)

    p_doc = sub.add_parser("doctor", help="Check bridge DB, permissions, project resolution, and plugin validation")
    p_doc.set_defaults(func=cmd_doctor)

    args = parser.parse_args()
    try:
        args.func(args)
    except (ValueError, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
