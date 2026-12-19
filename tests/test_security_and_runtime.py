"""Regression tests for security hardening and critical runtime fixes in PR #1."""

import asyncio
import enum
import importlib.util
import io
import json
import os
import sys
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_PY = ROOT / "scripts" / "python"
TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_PY))
sys.path.insert(0, str(TESTS))

import tunnel as tunnel_mod  # noqa: E402
import check_update as check_update_mod  # noqa: E402
import test_reconnect as T  # noqa: E402


def _load_py(name: str, filename: str):
    os.environ.setdefault("AGENTCALL_API_KEY", "test-key")
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_PY / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ── 1. Tunnel SSRF / authority injection & prefix boundary routing ──


@pytest.mark.parametrize("bad_path", [
    "/ui@169.254.169.254/latest/meta-data/",
    "/screenshare@127.0.0.1:2375/containers/json",
    "/webpage@evil.com/secret",
    "/@169.254.169.254/",
    "//evil.com/path",
    "http://169.254.169.254/",
    "relative/path",
    "/ui\\evil",
])
def test_tunnel_rejects_ssrf_and_authority_injection(bad_path):
    tc = tunnel_mod.TunnelClient("ws://example", "tid", "key", local_port=3000, screenshare_port=4000)
    with pytest.raises(ValueError):
        tc._resolve_local_url(bad_path)

    bv = _load_py("agentcall_bv_sec_test", "bridge-visual.py")
    btc = bv.BridgeTunnelClient("ws://example", "tid", "key", ui_port=3000, screenshare_port=4000)
    btc.webpage_port = 5000
    with pytest.raises(ValueError):
        btc._resolve_local_url(bad_path)


def test_tunnel_prefix_segment_boundaries_and_127_loopback():
    tc = tunnel_mod.TunnelClient("ws://example", "tid", "key", local_port=3000, screenshare_port=4000)
    assert tc._resolve_local_url("/ui") == "http://127.0.0.1:3000/"
    assert tc._resolve_local_url("/ui/") == "http://127.0.0.1:3000/"
    assert tc._resolve_local_url("/ui/app.js") == "http://127.0.0.1:3000/app.js"
    assert tc._resolve_local_url("/ui?v=1") == "http://127.0.0.1:3000/?v=1"
    # Must NOT strip /ui from a non-segment prefix like /ui-other
    assert tc._resolve_local_url("/ui-other") == "http://127.0.0.1:3000/ui-other"
    assert tc._resolve_local_url("/screenshare/slide.html") == "http://127.0.0.1:4000/slide.html"
    assert tc._resolve_local_url("/screenshare-other") == "http://127.0.0.1:3000/screenshare-other"


# ── 2. _ws_is_open works on both websockets 12-13 legacy enums and 14+ enums ──


def test_ws_is_open_accepts_distinct_legacy_state_enum():
    class LegacyState(enum.IntEnum):
        CONNECTING = 0
        OPEN = 1
        CLOSING = 2
        CLOSED = 3

    class FakeWS:
        def __init__(self, state):
            self.state = state

    bv = _load_py("agentcall_bv_ws_test", "bridge-visual.py")
    for fn in (tunnel_mod._ws_is_open, bv._ws_is_open):
        assert fn(FakeWS(LegacyState.OPEN)) is True
        assert fn(FakeWS(LegacyState.CLOSED)) is False
        assert fn(None) is False


# ── 3. TemplateServer path traversal & Windows UTF-8 rendering ──


def test_template_server_blocks_traversal_and_serves_all_templates_utf8(tmp_path):
    bv = _load_py("agentcall_bv_tpl_test", "bridge-visual.py")

    async def run():
        # Reject traversal in template_name
        for bad_name in ("..", "../scripts", "/etc", "pattern/..", "pattern\\..\\scripts", ""):
            srv, port = await bv.start_template_server(bad_name)
            assert srv is None and port == 0

        # Sibling directory prefix bypass test: <tmp>/tpl vs <tmp>/tpl-secret/secret.txt
        tpl_dir = tmp_path / "tpl"
        secret_dir = tmp_path / "tpl-secret"
        tpl_dir.mkdir()
        secret_dir.mkdir()
        (tpl_dir / "index.html").write_text("<h1>ok</h1>", encoding="utf-8")
        (secret_dir / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

        ts = bv.TemplateServer(str(tpl_dir), str(ROOT / "ui-templates" / "agentcall-audio.js"))

        class DummyReq:
            def __init__(self, filename):
                self.match_info = {"filename": filename}

        resp = await ts.handle_static(DummyReq("../tpl-secret/secret.txt"))
        assert resp.status == 403

        tasks_resp = await ts.handle_tasks(DummyReq(""))
        assert tasks_resp.headers.get("Cache-Control") == "no-store"

        # Every built-in template (including voice-agent with emojis) must serve cleanly as UTF-8
        for name in ("avatar", "blank", "dashboard", "orb", "pattern", "ring", "voice-agent"):
            tdir = ROOT / "ui-templates" / name
            ts_real = bv.TemplateServer(str(tdir), str(ROOT / "ui-templates" / "agentcall-audio.js"))
            idx_resp = await ts_real.handle_index(DummyReq(""))
            assert idx_resp.status == 200
            assert "html" in idx_resp.text.lower()
            js_resp = await ts_real.handle_shared_js(DummyReq(""))
            assert js_resp.status == 200
            assert "AgentCallAudio" in js_resp.text

    asyncio.run(run())


# ── 4. Non-dict stdin JSON & invalid webpage.open port do not crash read_stdin ──


def test_python_bridges_survive_null_stdin_and_validate_webpage_port(monkeypatch):
    bridge = _load_py("agentcall_bridge_null_test", "bridge.py")
    bv = _load_py("agentcall_bv_null_test", "bridge-visual.py")

    async def run_bridge():
        sent = []
        emitted = []

        class FakeClient:
            async def send(self, payload):
                sent.append(payload)
                return True

        monkeypatch.setattr(bridge, "emit", lambda e: emitted.append(e))
        monkeypatch.setattr(sys, "stdin", io.StringIO('null\n[]\n42\n{"command":"raise_hand"}\n{"command":"leave"}\n'))
        done = asyncio.Event()
        await asyncio.wait_for(
            bridge.read_stdin(FakeClient(), done, deque(), barge_in=None, sent_chats=deque(maxlen=5)),
            timeout=2.0,
        )
        assert any(e.get("event") == "command.ack" and e.get("command") == "raise_hand" for e in emitted)
        assert done.is_set()

    async def run_bv():
        emitted = []

        class FakeClient:
            async def send(self, payload):
                return True

        class DummyTunnel:
            webpage_port = 0

        monkeypatch.setattr(bv, "emit", lambda e: emitted.append(e))
        monkeypatch.setattr(
            sys, "stdin",
            io.StringIO(
                'null\n'
                '{"command":"webpage.open","port":"3000@evil.com"}\n'
                '{"command":"webpage.open","port":true}\n'
                '{"command":"webpage.open","port":99999}\n'
                '{"command":"leave"}\n'
            ),
        )
        done = asyncio.Event()
        tunnel = DummyTunnel()
        await asyncio.wait_for(
            bv.read_stdin(
                FakeClient(), done, set(), deque(),
                sent_chats=deque(maxlen=5),
                tunnel_client=tunnel, tunnel_base_url="https://t.example/k/abc",
            ),
            timeout=2.0,
        )
        errs = [e for e in emitted if e.get("event") == "webpage.error"]
        assert len(errs) == 3
        assert tunnel.webpage_port == 0
        assert done.is_set()

    asyncio.run(run_bridge())
    asyncio.run(run_bv())


# ── 5. Node bridges exit cleanly on {"command": "leave"} and survive null stdin ──


@pytest.mark.parametrize("cmd", [c for c in T.BRIDGES if "node" in str(c.values[0][0])])
def test_node_bridges_leave_exits_and_survives_null_stdin(cmd):
    async def body(srv, bridge):
        # Send JSON null first — must not crash bridge
        bridge.p.stdin.write(b"null\n")
        await bridge.p.stdin.drain()
        # Now send leave — bridge must ack, send meeting.leave, and exit promptly
        await bridge.send(command="leave", request_id="bye-1")
        await T.until(
            lambda: any(e.get("event") == "command.ack" and e.get("command") == "leave" for e in bridge.events),
            "leave ack", bridge,
        )
        rc = await asyncio.wait_for(bridge.p.wait(), timeout=5.0)
        assert rc == 0
        assert any(m.get("type") == "meeting.leave" for m in srv.commands)

    T.scenario(cmd, body)


# ── 5b. Visual bridges forward backend command.error for tasks.set in realtime ──


@pytest.mark.parametrize("cmd", T.VISUAL)
def test_visual_bridges_forward_realtime_tasks_set_backend_reply(cmd):
    async def body(srv, bridge):
        await srv.ws.send_json({
            "event": "command.error",
            "command": "tasks.set",
            "reason": "voice_not_ready",
            "message": "Voice not ready",
            "request_id": "t1",
        })
        await T.until(
            lambda: any(e.get("event") == "command.error" and e.get("command") == "tasks.set" for e in bridge.events),
            "tasks.set backend error", bridge,
        )
        err = next(e for e in bridge.events if e.get("event") == "command.error" and e.get("command") == "tasks.set")
        assert err["reason"] == "voice_not_ready"
        assert err["request_id"] == "t1"

    T.scenario(cmd + ["--voice-strategy", "realtime"], body)


# ── 6. join.py crash recovery in non-audio mode does not raise UnboundLocalError ──


def test_join_py_crash_recovery_non_audio_no_unbound_error(tmp_path, monkeypatch):
    join_mod = _load_py("agentcall_join_recover_test", "join.py")
    state_file = tmp_path / ".agentcall-state.json"
    state_file.write_text(json.dumps({
        "call_id": "call-recovered",
        "saved_at": datetime.now(timezone.utc).isoformat(),
    }), encoding="utf-8")

    class FakeClient:
        def __init__(self, api_key, base_url):
            pass
        async def get_call(self, call_id):
            return {"call_id": call_id, "status": "in_meeting"}
        async def connect_ws(self, call_id, on_event):
            on_event({"event": "call.ended", "reason": "done"})
        async def close(self):
            pass

    monkeypatch.setattr(join_mod, "STATE_FILE", str(state_file))
    monkeypatch.setattr(join_mod, "AgentCallClient", FakeClient)
    monkeypatch.setenv("AGENTCALL_API_KEY", "test-key")
    monkeypatch.setattr(sys, "argv", ["join.py", "https://meet.google.com/abc-defg-hij", "--mode", "webpage-av"])
    monkeypatch.setattr(sys, "stdin", io.StringIO(""))

    asyncio.run(join_mod.main())
    assert not state_file.exists()


# ── 7. check_update.py invalidates fresh cache after local version upgrade ──


def test_check_update_py_invalidates_cache_on_version_change(tmp_path, monkeypatch, capsys):
    cache_file = tmp_path / "update-check.json"
    cache_file.write_text(json.dumps({
        "cache_version": 1,
        "last_checked": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "latest_version": "1.1.28",
        "cached_result": {
            "current_version": "1.1.20",
            "latest_version": "1.1.28",
            "update_available": True,
        },
    }), encoding="utf-8")

    monkeypatch.setattr(check_update_mod, "cache_path", lambda: cache_file)
    monkeypatch.setattr(check_update_mod, "read_current_version", lambda: "1.1.28")
    monkeypatch.setattr(check_update_mod, "fetch_latest_version", lambda: "1.1.28")

    rc = check_update_mod.main()
    assert rc == 0
    out = json.loads(capsys.readouterr().out.strip())
    assert out["current_version"] == "1.1.28"
    assert out["update_available"] is False
    assert out["cached"] is False
    assert "marketplace update agentcall" in out["update_commands"]["marketplace"]
