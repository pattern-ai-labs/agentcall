"""--voice-strategy realtime-pro in all four bridges and run.sh: a realtime call with the pro voice; options that
don't exist there stop the script before the call and are all named with their correction. Run: pytest tests/"""

import asyncio
import os
import subprocess

import pytest

import test_join_reconnect as J
import test_reconnect as T
from test_reconnect import until

MEET = "https://meet.google.com/abc-defg-hij"
BAD = ["--voice", "male.firm", "--languages", "Malayalam,English", "--search", "off", "--interruption-loudness", "40"]


def commands():
    return [b.values[0] for b in T.BRIDGES + J.JOINS]


def run(cmd, *options):
    if cmd[0] == "node" and not T.NODE:
        pytest.skip("node / ws not installed")
    return subprocess.run([*cmd, MEET, *options], capture_output=True, text=True, timeout=30,
                          env=dict(os.environ, AGENTCALL_API_KEY="x", AGENTCALL_API_URL="http://127.0.0.1:1"))


@pytest.mark.parametrize("cmd", commands(), ids=lambda c: os.path.basename(c[-1]))
def test_every_option_that_is_not_there_is_named(cmd):
    done = run(cmd, "--voice-strategy", "realtime-pro", *BAD)
    assert done.returncode != 0 and done.stdout == ""
    for name in ("--voice:", "--languages:", "--search off:", "--interruption-loudness:", "Answer only in", "--voice-strategy realtime."):
        assert name in done.stderr, name


@pytest.mark.parametrize("cmd", commands(), ids=lambda c: os.path.basename(c[-1]))
def test_only_the_wrong_option_is_named(cmd):
    done = run(cmd, "--voice-strategy", "realtime-pro", "--voice", "female.breezy", "--search", "on")
    assert done.returncode != 0 and "--voice:" in done.stderr and "--search off:" not in done.stderr


@pytest.mark.parametrize("cmd", [b.values[0] for b in T.BRIDGES], ids=[b.id for b in T.BRIDGES])
def test_the_call_and_its_events(cmd, monkeypatch):
    if cmd[0] == "node" and not T.NODE:
        pytest.skip("node / ws not installed")

    created = {}
    create = T.FakeAgentCall._create

    async def keep(self, req):
        created.update(await req.json())
        return await create(self, req)
    monkeypatch.setattr(T.FakeAgentCall, "_create", keep)

    async def body(srv, bridge):
        assert created["voice_strategy"] == "realtime" and created["transcription"] is False
        assert created["realtime"] == {"engine": "pro", "trigger_words": ["juno", "zuno"], "audience": "team", "context": "ctx"}
        await srv.ws.send_json({"event": "agent.request", "request_id": "req-1", "question": "How many?", "transcript": []})
        await until(lambda: any(e["event"] == "agent.request" for e in bridge.events), "agent.request", bridge)
        await bridge.send(command="inject.natural", request_id="req-1", text="14")
        await until(lambda: any(c["type"] == "inject.natural" and c["request_id"] == "req-1" for c in srv.commands), "answer", bridge)
        for reason, rid, word in (("stopped", "req-1", "Don't say it again"), ("interrupted", None, "raise_hand"), ("failed", None, "send it again")):
            await srv.ws.send_json({"event": "agent.message_dropped", "reason": reason, "text": "14", "heard": "Four", **({"request_id": rid} if rid else {})})
            await until(lambda: any(e["event"] == "agent.message_dropped" and e["reason"] == reason for e in bridge.events), reason, bridge)
            got = next(e for e in bridge.events if e["event"] == "agent.message_dropped" and e["reason"] == reason)
            assert got["text"] == "14" and got["heard"] == "Four" and got.get("request_id") == rid and word in got["hint"]
        await bridge.send(command="raise_hand")
        await until(lambda: any(c["type"] == "meeting.raise_hand" for c in srv.commands), "raised hand", bridge)
        await bridge.send(command="tts.speak", text="hi")
        await until(lambda: any(e["event"] == "command.error" and e["command"] == "tts.speak" for e in bridge.events), "refused", bridge)
        srv.call_status = "ended"
        await bridge.send(command="leave")
        await asyncio.wait_for(bridge.p.wait(), 10)
    T.scenario([*cmd, "--voice-strategy", "realtime-pro", "--trigger-words", "juno, zuno", "--audience", "team", "--context", "ctx"], body)
