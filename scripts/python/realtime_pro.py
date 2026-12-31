"""--voice-strategy realtime-pro: a realtime call with the pro voice. Same events and commands as realtime;
some options don't exist there. Shared by bridge.py, bridge-visual.py and join.py (Node: stdin-commands.js)."""


def pro_error(args) -> str:
    """Every option that realtime-pro doesn't have, with the way to correct it; "" if all is fine."""
    bad = []
    if args.voice:
        bad.append("--voice: it has one fixed voice, remove the option")
    if args.languages:
        bad.append('--languages: remove it and name the language in --context, for example "Answer only in Malayalam."')
    if args.search == "off":
        bad.append("--search off: it decides itself when to look something up, remove the option")
    if args.interruption_loudness is not None:
        bad.append("--interruption-loudness: remove the option")
    if not bad:
        return ""
    return ("not available with --voice-strategy realtime-pro:\n  - " + "\n  - ".join(bad)
            + "\nTo use these options, choose --voice-strategy realtime.")


def pro_config(args) -> dict:
    """The call's `realtime` block."""
    config = {
        "engine": "pro",
        "trigger_words": [w.strip() for w in args.trigger_words.split(",") if w.strip()],
        "audience": args.audience,
    }
    if args.context:
        config["context"] = args.context
    return config


DROPPED_HINTS = {
    "stopped": "Somebody asked the bot to stop. Don't say it again: send_chat if it matters, else drop it.",
    "interrupted": "People talked over it twice. You decide: critical = raise_hand, then send it again; useful = send_chat; else drop it.",
    "failed": "The bot could not say it. You decide: critical = send it again; useful = send_chat; else drop it.",
}


def dropped_event(event: dict) -> dict:
    """agent.message_dropped for the agent: a text people didn't hear, with what to do about it."""
    out = {"event": "agent.message_dropped", "reason": event.get("reason", ""),
           "text": event.get("text", ""), "heard": event.get("heard", "")}
    if event.get("request_id"):
        out["request_id"] = event["request_id"]
    out["hint"] = DROPPED_HINTS.get(out["reason"], DROPPED_HINTS["interrupted"])
    return out
