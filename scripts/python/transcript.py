#!/usr/bin/env python3
"""Render a bridge --output JSONL file as a readable transcript.

Usage:
    python scripts/python/transcript.py meeting-events.jsonl
    python scripts/python/transcript.py meeting-events.jsonl --format markdown --output meeting.md
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

SPOKEN_EVENTS = frozenset({"user.message", "transcript.final", "voice.text"})


def _speaker(event: dict, bot_name: str) -> str:
    if event.get("event") == "voice.text":
        return bot_name
    speaker = event.get("speaker")
    if isinstance(speaker, dict):
        return str(speaker.get("name") or speaker.get("id") or "Unknown")
    if isinstance(speaker, str) and speaker.strip():
        return speaker.strip()
    return "Unknown"


def _clock(timestamp) -> str:
    """HH:MM:SS from an ISO timestamp, or '' when it is missing."""
    if not isinstance(timestamp, str):
        return ""
    marker = timestamp.find("T")
    if marker == -1 or len(timestamp) < marker + 9:
        return ""
    return timestamp[marker + 1:marker + 9]


def _line(event: dict, bot_name: str, output_format: str) -> str:
    text = event.get("text")
    if not isinstance(text, str) or not text.strip():
        return ""
    speaker = _speaker(event, bot_name)
    clock = _clock(event.get("timestamp"))
    if output_format == "markdown":
        label = f"**{speaker}**" + (f" {clock}" if clock else "")
        return f"- {label}: {text.strip()}"
    label = f"{clock} {speaker}" if clock else speaker
    return f"{label}: {text.strip()}"


def render(events, output_format: str = "text", bot_name: str = "Bot") -> str:
    lines = []
    for event in events:
        if not isinstance(event, dict):
            continue
        name = event.get("event") or event.get("type") or ""
        if name not in SPOKEN_EVENTS:
            continue
        line = _line(event, bot_name, output_format)
        if line:
            lines.append(line)

    if output_format == "markdown":
        body = "\n".join(lines) if lines else "_No spoken lines found._"
        return f"# Meeting transcript\n\n{body}\n"
    return "\n".join(lines) + ("\n" if lines else "")


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(
        description="Render a bridge --output JSONL file as a readable transcript."
    )
    parser.add_argument("events", type=Path, help="JSONL file written by a bridge --output")
    parser.add_argument("--format", choices=("text", "markdown"), default="text")
    parser.add_argument("--output", type=Path, help="Write here instead of stdout")
    parser.add_argument("--bot-name", default="Bot", help="Label for voice.text lines")
    args = parser.parse_args(argv)

    try:
        raw = args.events.read_text(encoding="utf-8")
    except OSError as exc:
        parser.error(f"cannot read {args.events}: {exc}")

    events = []
    for number, line in enumerate(raw.splitlines(), 1):
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError as exc:
            print(f"warning: skipped malformed line {number}: {exc.msg}", file=sys.stderr)

    result = render(events, args.format, args.bot_name)
    if args.output:
        try:
            args.output.write_text(result, encoding="utf-8")
        except OSError as exc:
            parser.error(f"cannot write {args.output}: {exc}")
    else:
        sys.stdout.write(result)


if __name__ == "__main__":
    main()
