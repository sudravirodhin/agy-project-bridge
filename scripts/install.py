#!/usr/bin/env python3
"""Cross-platform dry-run-first installer for the agy-project-bridge Antigravity plugin."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bridge_core  # noqa: E402

PLUGIN_ID = "agy-project-bridge"
SKIP_DIR_NAMES = {"__pycache__", ".pytest_cache", ".mypy_cache"}
SKIP_SUFFIXES = {".pyc", ".pyo"}


def default_python_command(target_platform: str, explicit_python: Optional[str]) -> str:
    if explicit_python:
        return explicit_python.strip()
    plat = target_platform.lower()
    if plat == "auto":
        return "python" if os.name == "nt" else "python3"
    return "python" if plat == "windows" else "python3"


def adapt_mcp_config(raw: Dict[str, Any], python_cmd: str) -> Dict[str, Any]:
    out = json.loads(json.dumps(raw))
    servers = out.get("mcpServers") or {}
    srv = servers.get(PLUGIN_ID)
    if isinstance(srv, dict):
        srv["command"] = python_cmd
    return out


def adapt_hooks_config(raw: Dict[str, Any], python_cmd: str) -> Dict[str, Any]:
    out = json.loads(json.dumps(raw))
    group = out.get("agy-project-bridge-mailbox")
    if isinstance(group, dict):
        for event_name, handlers in group.items():
            if not isinstance(handlers, list):
                continue
            for h in handlers:
                if isinstance(h, dict) and isinstance(h.get("command"), str):
                    cmd = h["command"]
                    if cmd.startswith("python3 ") or cmd.startswith("python "):
                        _, rest = cmd.split(" ", 1)
                        h["command"] = f"{python_cmd} {rest}"
    return out


def _collect_source_files(source_dir: Path) -> List[Path]:
    files: List[Path] = []
    for root, dirs, filenames in os.walk(source_dir):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIR_NAMES and not d.startswith("."))
        for fn in sorted(filenames):
            p = Path(root) / fn
            if fn.startswith(".") or p.suffix in SKIP_SUFFIXES:
                continue
            files.append(p)
    return files


def _find_agy_bin() -> Optional[str]:
    found = shutil.which("agy")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("agy.exe" if os.name == "nt" else "agy")
    return str(candidate) if candidate.is_file() else None


def install_plugin(
    source_dir: Path,
    dest_dir: Path,
    state_dir: Path,
    backup_root: Path,
    python_cmd: str,
    execute: bool,
    run_validate: bool = True,
) -> Dict[str, Any]:
    source_files = _collect_source_files(source_dir)
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    backup_dir = backup_root / f"{PLUGIN_ID}-{ts}"

    plan: Dict[str, Any] = {
        "dry_run": not execute,
        "source_dir": str(source_dir),
        "dest_dir": str(dest_dir),
        "state_dir": str(state_dir),
        "python_command": python_cmd,
        "files_count": len(source_files),
        "would_backup_existing": dest_dir.exists(),
        "backup_dir": str(backup_dir) if dest_dir.exists() else None,
        "policy_exists": (state_dir / "policy.json").exists(),
        "db_exists": (state_dir / "bridge.db").exists(),
    }

    if not execute:
        return plan

    if dest_dir.exists():
        backup_root.mkdir(parents=True, exist_ok=True)
        shutil.move(str(dest_dir), str(backup_dir))

    dest_dir.mkdir(parents=True, exist_ok=True)
    for src in source_files:
        rel = src.relative_to(source_dir)
        dst = dest_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if rel.as_posix() == "mcp_config.json":
            with src.open("r", encoding="utf-8") as fh:
                data = adapt_mcp_config(json.load(fh), python_cmd)
            with dst.open("w", encoding="utf-8") as fh:
                json.dump(data, fh, indent=2)
                fh.write("\n")
        elif rel.as_posix() == "hooks.json":
            with src.open("r", encoding="utf-8") as fh:
                data = adapt_hooks_config(json.load(fh), python_cmd)
            with dst.open("w", encoding="utf-8") as fh:
                json.dump(data, fh, indent=2)
                fh.write("\n")
        else:
            shutil.copy2(src, dst)
            if os.name != "nt" and src.suffix == ".py":
                os.chmod(dst, 0o755)

    store = bridge_core.BridgeStore(state_dir=state_dir)
    plan["policy_initialized"] = str(store.state_dir / "policy.json")
    plan["db_initialized"] = str(store.db_path)

    if run_validate:
        agy_bin = _find_agy_bin()
        if agy_bin:
            proc = subprocess.run(
                [agy_bin, "plugin", "validate", "--strict", "--json", str(dest_dir)],
                capture_output=True,
                text=True,
                check=False,
            )
            plan["plugin_validate"] = {
                "exit_code": proc.returncode,
                "stdout": proc.stdout.strip(),
                "stderr": proc.stderr.strip(),
            }
        else:
            plan["plugin_validate"] = {"skipped": "agy binary not found on PATH"}

    return plan


def main() -> int:
    parser = argparse.ArgumentParser(description="Install agy-project-bridge plugin cleanly (dry-run unless --yes).")
    parser.add_argument(
        "--source",
        default=str(Path(__file__).resolve().parent.parent),
        help="Source plugin directory",
    )
    parser.add_argument(
        "--dest",
        default=str(Path.home() / ".gemini" / "config" / "plugins" / PLUGIN_ID),
        help="Target installed plugin directory",
    )
    parser.add_argument(
        "--state-dir",
        default=str(bridge_core.get_state_dir()),
        help="Persistent bridge state directory (policy.json & bridge.db)",
    )
    parser.add_argument(
        "--backup-dir",
        default=str(Path.home() / ".gemini" / "config" / "plugins-backup"),
        help="Backup root when replacing an existing install (zero rm)",
    )
    parser.add_argument(
        "--platform",
        default="auto",
        choices=["auto", "posix", "windows"],
        help="Target platform for Python command adaptation",
    )
    parser.add_argument("--python", default=None, help="Explicit Python executable name or path")
    parser.add_argument("--no-validate", action="store_true", help="Skip agy plugin validate")
    parser.add_argument("--yes", action="store_true", help="Execute installation (default is dry-run)")
    args = parser.parse_args()

    py_cmd = default_python_command(args.platform, args.python)
    result = install_plugin(
        source_dir=Path(args.source).expanduser().resolve(),
        dest_dir=Path(args.dest).expanduser().resolve(),
        state_dir=Path(args.state_dir).expanduser().resolve(),
        backup_root=Path(args.backup_dir).expanduser().resolve(),
        python_cmd=py_cmd,
        execute=args.yes,
        run_validate=not args.no_validate,
    )
    print(json.dumps(result, indent=2))
    val = result.get("plugin_validate") or {}
    if val.get("exit_code", 0) != 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
