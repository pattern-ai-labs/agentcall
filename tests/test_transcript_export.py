"""Transcript export from a bridge --output JSONL file. Run: pytest tests/"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "python" / "transcript.py"

EVENTS = [
    {"event": "call.created", "call_id": "c1"},
    {"event": "user.message", "speaker": "Dana", "text": "Name one planet.",
     "timestamp": "2026-12-16T11:37:50.123456789Z"},
    {"event": "voice.text", "text": "Mars.", "timestamp": "2026-12-16T11:37:53.4Z"},
    {"type": "transcript.final", "speaker": {"name": "Alice", "id": "p-2"},
     "text": "And a moon?", "timestamp": "2026-12-16T11:37:56Z"},
    {"event": "transcript.partial", "text": "And a"},
    {"event": "user.message", "speaker": "Dana", "text": "No time."},
    {"event": "voice.text", "text": "   "},
]


def run(tmp_path, extra=()):
    source = tmp_path / "meeting-events.jsonl"
    source.write_text("\n".join(json.dumps(event) for event in EVENTS) + "\nnot-json\n", encoding="utf-8")
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(source), *extra],
        capture_output=True,
        text=True,
        timeout=30,
    )


def test_text_output(tmp_path):
    result = run(tmp_path)
    assert result.returncode == 0, result.stderr
    assert result.stdout == (
        "11:37:50 Dana: Name one planet.\n"
        "11:37:53 Bot: Mars.\n"
        "11:37:56 Alice: And a moon?\n"
        "Dana: No time.\n"
    )
    assert "malformed line" in result.stderr


def test_markdown_output_to_a_file(tmp_path):
    target = tmp_path / "meeting.md"
    result = run(tmp_path, ["--format", "markdown", "--bot-name", "Juno", "--output", str(target)])
    assert result.returncode == 0, result.stderr
    assert result.stdout == ""
    assert target.read_text(encoding="utf-8") == (
        "# Meeting transcript\n\n"
        "- **Dana** 11:37:50: Name one planet.\n"
        "- **Juno** 11:37:53: Mars.\n"
        "- **Alice** 11:37:56: And a moon?\n"
        "- **Dana**: No time.\n"
    )


def test_no_spoken_lines_has_a_placeholder(tmp_path):
    source = tmp_path / "empty.jsonl"
    source.write_text('{"event": "call.created"}\n', encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(SCRIPT), str(source), "--format", "markdown"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "# Meeting transcript\n\n_No spoken lines found._\n"
