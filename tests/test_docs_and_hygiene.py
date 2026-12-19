"""Checks for reference doc accuracy, relative markdown links, governance files, and elevenlabs-voice."""

import py_compile
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def test_governance_files_and_gitignore():
    assert (ROOT / "SECURITY.md").is_file()
    assert (ROOT / "CONTRIBUTING.md").is_file()
    gi = (ROOT / ".gitignore").read_text(encoding="utf-8")
    assert ".agentcall-state.json" in gi
    assert ".venv/" in gi


def test_reference_docs_match_current_contracts():
    api_md = (ROOT / "references" / "api.md").read_text(encoding="utf-8")
    assert "played[]" in api_md and "not_played[]" in api_md
    assert "not_in_realtime" in api_md
    assert "bring-your-own-voice.md" in api_md

    ui_md = (ROOT / "references" / "guides" / "ui-templates.md").read_text(encoding="utf-8")
    assert "`pattern`" in ui_md and "`ring`" in ui_md

    ih_md = (ROOT / "references" / "guides" / "interruption-handling.md").read_text(encoding="utf-8")
    assert '"played"' in ih_md and '"not_played"' in ih_md

    wa_md = (ROOT / "references" / "guides" / "webpage-audio.md").read_text(encoding="utf-8")
    assert 'add a "Click to start" button' not in wa_md


def test_first_party_markdown_relative_links_resolve():
    link_re = re.compile(r"\[[^\]]+\]\(([^)#\s]+)\)")
    broken = []
    for md in ROOT.rglob("*.md"):
        if "node_modules" in md.parts or ".git" in md.parts:
            continue
        text = md.read_text(encoding="utf-8")
        # Strip fenced code blocks so illustrative snippets aren't treated as repo links
        stripped = re.sub(r"```[\s\S]*?```", "", text)
        for m in link_re.finditer(stripped):
            target = m.group(1)
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            resolved = (md.parent / target).resolve()
            if not resolved.exists():
                broken.append(f"{md.relative_to(ROOT)} -> {target}")
    assert not broken, f"Broken relative links: {broken}"


def test_elevenlabs_voice_examples_syntax_and_guards():
    py_file = ROOT / "examples" / "elevenlabs-voice" / "agent.py"
    js_file = ROOT / "examples" / "elevenlabs-voice" / "agent.js"
    py_compile.compile(str(py_file), doraise=True)
    assert "if buf:" in py_file.read_text(encoding="utf-8")
    if shutil.which("node"):
        res = subprocess.run(["node", "--check", str(js_file)], capture_output=True, text=True)
        assert res.returncode == 0, res.stderr
    js_src = js_file.read_text(encoding="utf-8")
    assert "this.ws.readyState === WebSocket.OPEN" in js_src
    assert "if (buf.length > 0)" in js_src
