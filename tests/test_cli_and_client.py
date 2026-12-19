"""Tests for doctor.py, agentcall.py, reserve.py bounds/overflow, and run.ps1."""

import asyncio
import json
import subprocess
import sys
from pathlib import Path

import pytest
from aiohttp import web

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_PY = ROOT / "scripts" / "python"
sys.path.insert(0, str(SCRIPTS_PY))

import agentcall as agentcall_mod  # noqa: E402
import doctor as doctor_mod  # noqa: E402
import reserve as reserve_mod  # noqa: E402


def test_reserve_py_overflow_and_count_bounds(tmp_path):
    with pytest.raises(ValueError, match="out of range"):
        reserve_mod.parse_start("+999999999d")

    for bad_count in ("0", "5", "-1"):
        res = subprocess.run(
            [sys.executable, str(SCRIPTS_PY / "reserve.py"), "book", "--start", "+10m", "--count", bad_count],
            env={"AGENTCALL_API_KEY": "ak_test", "HOME": str(tmp_path), "USERPROFILE": str(tmp_path)},
            capture_output=True,
            text=True,
        )
        assert res.returncode == 2
        assert "1 and 4" in res.stderr


def test_doctor_py_reports_environment_and_strict_mode(tmp_path, monkeypatch):
    cfg = tmp_path / "config.json"
    monkeypatch.setattr(doctor_mod, "CONFIG_PATH", cfg)
    monkeypatch.delenv("AGENTCALL_API_KEY", raising=False)
    monkeypatch.delenv("AGENTCALL_API_URL", raising=False)

    report = doctor_mod.run_diagnostics()
    assert report["runtime"] == "python"
    assert report["api_key_configured"] is False
    assert report["ok"] is False
    assert any("API key" in i for i in report["issues"])

    monkeypatch.setenv("AGENTCALL_API_KEY", "ak_test")
    report2 = doctor_mod.run_diagnostics()
    assert report2["api_key_configured"] is True
    assert report2["api_key_source"] == "env"


def test_agentcall_py_get_transcript_supports_json_and_text():
    async def run():
        app = web.Application()

        async def handle_transcript(request):
            fmt = request.query.get("format", "json")
            if fmt == "text":
                return web.Response(text="[00:00:01] Alice: Hello", content_type="text/plain")
            return web.json_response({"entries": [{"speaker": "Alice", "text": "Hello"}]})

        app.router.add_get("/v1/calls/{id}/transcript", handle_transcript)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]

        client = agentcall_mod.AgentCallClient(api_key="ak_test", base_url=f"http://127.0.0.1:{port}/")
        try:
            assert client.base_url == f"http://127.0.0.1:{port}"
            j = await client.get_transcript("call-1", fmt="json")
            assert j["entries"][0]["speaker"] == "Alice"
            t = await client.get_transcript("call-1", fmt="text")
            assert "Alice: Hello" in t
        finally:
            await client.close()
            await runner.cleanup()

    asyncio.run(run())


@pytest.mark.skipif(sys.platform != "win32", reason="PowerShell launcher test runs on Windows")
def test_run_ps1_parses_and_dispatches_help():
    res = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "scripts" / "run.ps1"), "--help"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert res.returncode == 0
    assert "meet_url" in res.stdout or "usage:" in res.stdout.lower()
