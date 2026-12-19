#!/usr/bin/env python3
"""Environment diagnostics for the AgentCall skill (stdlib only).

Prints a JSON report covering Python version, required packages, config/API key
presence, and skill manifest version. Always exits 0 unless --strict is given
and a blocking issue is found.
"""

import argparse
import importlib.util
import json
import os
import platform
import sys
from pathlib import Path

CONFIG_PATH = Path.home() / ".agentcall" / "config.json"


def _skill_version() -> str:
    plugin_json = Path(__file__).resolve().parent.parent.parent / ".claude-plugin" / "plugin.json"
    try:
        return str(json.loads(plugin_json.read_text(encoding="utf-8")).get("version", "unknown"))
    except Exception:
        return "unknown"


def _load_config() -> tuple[dict, str]:
    if not CONFIG_PATH.exists():
        return {}, ""
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {}, "config.json is not a JSON object"
        return data, ""
    except (json.JSONDecodeError, OSError) as e:
        return {}, str(e)


def run_diagnostics() -> dict:
    py_ok = sys.version_info >= (3, 10)
    deps = {name: importlib.util.find_spec(name) is not None for name in ("aiohttp", "websockets")}
    cfg, cfg_err = _load_config()
    env_key = bool(os.environ.get("AGENTCALL_API_KEY", "").strip())
    cfg_key = bool(str(cfg.get("api_key", "")).strip())
    api_url = (os.environ.get("AGENTCALL_API_URL") or cfg.get("api_url") or "https://api.agentcall.dev").rstrip("/")

    issues = []
    if not py_ok:
        issues.append(f"Python 3.10+ required (found {platform.python_version()})")
    missing = [k for k, ok in deps.items() if not ok]
    if missing:
        issues.append(f"Missing Python packages: {', '.join(missing)} (pip install -r scripts/python/requirements.txt)")
    if cfg_err:
        issues.append(f"Could not read {CONFIG_PATH}: {cfg_err}")
    if not env_key and not cfg_key:
        issues.append("API key not configured (set AGENTCALL_API_KEY or run scripts/python/register.py)")

    return {
        "ok": len(issues) == 0,
        "runtime": "python",
        "python_version": platform.python_version(),
        "platform": platform.system(),
        "skill_version": _skill_version(),
        "dependencies": deps,
        "config_path": str(CONFIG_PATH),
        "config_exists": CONFIG_PATH.exists(),
        "api_key_configured": env_key or cfg_key,
        "api_key_source": "env" if env_key else ("config" if cfg_key else "none"),
        "api_url": api_url,
        "issues": issues,
    }


def main() -> int:
    p = argparse.ArgumentParser(description="Check local environment for AgentCall scripts.")
    p.add_argument("--strict", action="store_true", help="exit 1 if any issue is found")
    args = p.parse_args()
    report = run_diagnostics()
    print(json.dumps(report, indent=2), flush=True)
    return 0 if (not args.strict or report["ok"]) else 1


if __name__ == "__main__":
    sys.exit(main())
