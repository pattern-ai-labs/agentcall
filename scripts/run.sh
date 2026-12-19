#!/bin/bash
# Runtime detection — dispatch to whichever runtime is actually usable,
# not just whichever binary happens to be first on PATH.
#
# PATH presence alone isn't proof a runtime works:
#   - a system python3 can exist without aiohttp/websockets installed,
#     surfacing as a ModuleNotFoundError deep inside join.py
#   - on Windows (Git Bash / WSL), `python3` may hit the WindowsApps stub
#     while `python` or `py -3` points to the real interpreter
#   - Node.js < 18 lacks global fetch() and AbortSignal.timeout()
# So each candidate is checked before being trusted, with Python preferred.
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
    DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
    SOURCE="$(readlink "$SOURCE")"
    [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"

find_python() {
    for bin in python3 python; do
        if command -v "$bin" &>/dev/null && "$bin" -c "import aiohttp, websockets" &>/dev/null; then
            echo "$bin"
            return 0
        fi
    done
    return 1
}

node_ok() {
    command -v node &>/dev/null \
        && node -e "const major = parseInt(process.versions.node.split('.')[0], 10); if (major < 18) process.exit(1);" &>/dev/null \
        && (cd "$SCRIPT_DIR/node" && node -e "import('ws').then(() => process.exit(0), () => process.exit(1))" &>/dev/null)
}

PY_BIN="$(find_python)"
if [ -n "$PY_BIN" ]; then
    exec "$PY_BIN" "$SCRIPT_DIR/python/join.py" "$@"
elif node_ok; then
    exec node "$SCRIPT_DIR/node/join.js" "$@"
else
    echo "Error: no working Python or Node.js (>= 18) runtime found." >&2
    if command -v python3 &>/dev/null || command -v python &>/dev/null; then
        echo "  Python is on PATH but missing deps — run: pip install -r \"$SCRIPT_DIR/python/requirements.txt\"" >&2
    fi
    if command -v node &>/dev/null; then
        echo "  node is on PATH but needs Node >= 18 and ws — run: npm install --prefix \"$SCRIPT_DIR/node\"" >&2
    fi
    if ! command -v python3 &>/dev/null && ! command -v python &>/dev/null && ! command -v node &>/dev/null; then
        echo "  neither python nor node was found on PATH" >&2
    fi
    exit 1
fi
