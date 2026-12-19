# Contributing

Thanks for helping improve AgentCall!

## Prerequisites

- Python 3.10+ (`pip install -r scripts/python/requirements.txt pytest`)
- Node.js 18+ (`npm install --prefix scripts/node`)

Installing `scripts/node` dependencies is required so the cross-runtime Node bridge tests in `pytest` run instead of skipping.

## Running Tests

Run both the Node unit tests and the Python / cross-runtime test suite:

```bash
node --test tests/*.mjs
python -m pytest tests/ -v
```

## Guidelines

- Keep Python (`scripts/python/`) and Node (`scripts/node/`) scripts in parity when changing CLI flags, stdin commands, or emitted events.
- Keep `scripts/python/register.py`, `reserve.py`, `zoom.py`, `check_update.py` and their Node counterparts stdlib-only so they work before dependency installation.
- Avoid introducing external CDN dependencies in `ui-templates/`.
- Keep pull requests focused and include regression tests for bug fixes.
