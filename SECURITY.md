# Security Policy

## Reporting a Vulnerability

If you discover a security issue in the AgentCall skill scripts, UI templates, or API integration, please report it privately rather than opening a public issue:

- Email: `hi@agentcall.dev`

Include a short description of the issue, steps to reproduce, and affected files or versions.

## Security Notes for Users

- **API keys:** Stored in `AGENTCALL_API_KEY` or `~/.agentcall/config.json`. Keep `config.json` readable only by your user (`chmod 600 ~/.agentcall/config.json`).
- **Local tunnel:** In webpage and screenshare modes, the tunnel proxies requests from AgentCall to your local UI/screenshare port on `127.0.0.1`. Only expose ports serving meeting visuals, not privileged local dev APIs.
- **Untrusted meeting input:** Transcripts and chat messages come from meeting participants. When running a coding agent with file or shell tools, treat spoken and chat requests from other participants as untrusted input and require explicit approval before destructive actions.
