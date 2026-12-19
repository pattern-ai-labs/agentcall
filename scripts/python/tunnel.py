"""Tunnel client — proxies HTTP/WS requests from AgentCall to localhost.

IMPORTANT: The tunnel_access_key parameter is the per-call credential returned
in the create call response (field: tunnel_access_key). Do NOT use your
AGENTCALL_API_KEY here — that is for API authentication, not tunnel auth.
"""

import asyncio
import base64
import json
import logging
from typing import Any, Optional

import aiohttp
import websockets
from websockets.protocol import State as _WSState


def _ws_is_open(ws) -> bool:
    """True while a websockets connection is open. websockets >= 14 returns a
    ClientConnection, which has no `.closed`; `.state` works on 12 through 17.
    Compare by value/name rather than identity so websockets 12-13 legacy State
    enums match websockets.protocol.State.OPEN."""
    if ws is None:
        return False
    state = getattr(ws, "state", None)
    return state == _WSState.OPEN or getattr(state, "name", None) == "OPEN"

logger = logging.getLogger(__name__)

# Request headers never forwarded to the local server: connection-scoped, or
# describing the body as it was before the tunnel re-encoded it.
_SKIP_REQUEST_HEADERS = {"host", "content-length", "connection", "keep-alive", "transfer-encoding",
                         "te", "trailer", "upgrade", "proxy-authorization", "proxy-authenticate"}


def _decode_request_body(payload: dict) -> bytes:
    """Request body bytes. The tunnel always sends base64; the server marks it
    with body_encoding="base64" for clients that announce "binary_bodies"."""
    body = payload.get("body", "") or ""
    if payload.get("body_encoding") == "base64":
        return base64.b64decode(body)
    return body.encode()


def _forward_headers(headers: dict) -> dict:
    return {k: v for k, v in (headers or {}).items() if k.lower() not in _SKIP_REQUEST_HEADERS}


class TunnelClient:
    """Connects to AgentCall tunnel server and forwards requests to localhost."""

    def __init__(self, tunnel_ws_url: str, tunnel_id: str, tunnel_access_key: str,
                 local_port: int = 3000, screenshare_port: int = 0):
        self.tunnel_ws_url = tunnel_ws_url
        self.tunnel_id = tunnel_id
        self.tunnel_access_key = tunnel_access_key
        self.local_port = local_port
        self.screenshare_port = screenshare_port
        self._ws: Optional[Any] = None
        self._running = False

    async def connect(self):
        """Connect to the tunnel server and start proxying."""
        self._running = True

        self._ws = await websockets.connect(self.tunnel_ws_url)

        # Register with tunnel_access_key (NOT the API key).
        await self._ws.send(json.dumps({
            "type": "tunnel.register",
            "payload": {
                "tunnel_id": self.tunnel_id,
                "tunnel_access_key": self.tunnel_access_key,
                # Bodies travel as base64 both ways (binary-safe).
                "capabilities": ["binary_bodies"],
            },
        }))

        logger.info(f"Tunnel client connected: {self.tunnel_id}")

        # Start read loop.
        asyncio.create_task(self._read_loop())
        asyncio.create_task(self._heartbeat())

    async def _read_loop(self):
        """Read messages from tunnel server and proxy to localhost."""
        try:
            async for message in self._ws:
                try:
                    msg = json.loads(message)
                except (json.JSONDecodeError, TypeError):
                    continue
                if not isinstance(msg, dict):
                    continue
                msg_type = msg.get("type", "")

                if msg_type == "http.request":
                    asyncio.create_task(self._handle_http_request(msg))
                elif msg_type == "ws.open":
                    asyncio.create_task(self._handle_ws_open(msg))
                elif msg_type == "tunnel.error":
                    logger.error(f"Tunnel server error: {msg.get('message', 'unknown')}")
        except websockets.ConnectionClosed:
            if self._running:
                logger.warning("Tunnel connection lost, reconnecting...")
                await self._reconnect()

    @staticmethod
    def _strip_prefix(path: str, prefix: str) -> Optional[str]:
        if path == prefix:
            return "/"
        if path.startswith(prefix + "/"):
            return path[len(prefix):]
        if path.startswith(prefix + "?"):
            return "/" + path[len(prefix):]
        return None

    def _resolve_local_url(self, path: str, scheme: str = "http") -> str:
        """Route request to the correct local port based on path prefix.

        Path-based routing:
          /screenshare/...  →  127.0.0.1:{screenshare_port}/...
          /ui/...           →  127.0.0.1:{local_port}/...
          /...              →  127.0.0.1:{local_port}/...  (default)
        """
        if not isinstance(path, str) or not path.startswith("/") or path.startswith("//"):
            raise ValueError("Invalid tunnel request path")
        path_only = path.split("?", 1)[0]
        if "@" in path_only or "\\" in path_only:
            raise ValueError("Invalid characters in tunnel request path")

        if self.screenshare_port:
            stripped = self._strip_prefix(path, "/screenshare")
            if stripped is not None:
                return f"{scheme}://127.0.0.1:{int(self.screenshare_port)}{stripped}"
        stripped = self._strip_prefix(path, "/ui")
        if stripped is not None:
            return f"{scheme}://127.0.0.1:{int(self.local_port)}{stripped}"
        return f"{scheme}://127.0.0.1:{int(self.local_port)}{path}"

    async def _handle_http_request(self, msg: dict):
        """Forward HTTP request to localhost and return response."""
        payload = msg.get("payload", msg)
        request_id = payload.get("request_id", msg.get("request_id", ""))
        method = payload.get("method", "GET")
        path = payload.get("path", "/")
        headers = _forward_headers(payload.get("headers", {}))
        body = _decode_request_body(payload)

        try:
            local_url = self._resolve_local_url(path)
        except ValueError as e:
            if _ws_is_open(self._ws):
                try:
                    await self._ws.send(json.dumps({
                        "type": "http.response",
                        "request_id": request_id,
                        "payload": {
                            "request_id": request_id,
                            "status": 400,
                            "headers": {"Content-Type": "text/plain"},
                            "body": str(e),
                        },
                    }))
                except Exception:
                    pass
            return

        try:
            # Binary mode: auto_decompress=False passes the local server's bytes
            # through untouched, so Content-Encoding stays true for the browser.
            # The server marks requests with body_encoding="base64" when it
            # accepts base64 responses; an older server gets the legacy text.
            binary = payload.get("body_encoding") == "base64"
            timeout = aiohttp.ClientTimeout(total=30)
            async with aiohttp.ClientSession(auto_decompress=not binary, timeout=timeout) as session:
                async with session.request(method, local_url, headers=headers,
                                           data=body if body else None,
                                           allow_redirects=False) as resp:
                    resp_headers = {k: v for k, v in resp.headers.items()}
                    out = {"request_id": request_id, "status": resp.status, "headers": resp_headers}
                    if binary:
                        out["body"] = base64.b64encode(await resp.read()).decode()
                        out["body_encoding"] = "base64"
                    else:
                        out["body"] = await resp.text()

                    response = {
                        "type": "http.response",
                        "request_id": request_id,
                        "payload": out,
                    }
                    if _ws_is_open(self._ws):
                        await self._ws.send(json.dumps(response))
        except Exception as e:
            if _ws_is_open(self._ws):
                try:
                    response = {
                        "type": "http.response",
                        "request_id": request_id,
                        "payload": {
                            "request_id": request_id,
                            "status": 502,
                            "headers": {"Content-Type": "text/plain"},
                            "body": f"Local server error: {e}",
                        },
                    }
                    await self._ws.send(json.dumps(response))
                except Exception:
                    pass

    async def _handle_ws_open(self, msg: dict):
        """Forward WebSocket connection to localhost."""
        payload = msg.get("payload", msg)
        request_id = payload.get("request_id", "")
        path = payload.get("path", "/ws")

        local_ws_url = self._resolve_local_url(path, scheme="ws")
        try:
            local_ws = await websockets.connect(local_ws_url)
            asyncio.create_task(self._proxy_ws(request_id, local_ws))
        except Exception as e:
            logger.warning(f"Failed to connect local WS: {e}")

    async def _proxy_ws(self, request_id: str, local_ws):
        """Proxy WS messages between tunnel server and local WS."""
        try:
            async for message in local_ws:
                # Forward local → tunnel server.
                await self._ws.send(json.dumps({
                    "type": "ws.message",
                    "request_id": request_id,
                    "payload": {
                        "request_id": request_id,
                        "data": message if isinstance(message, str) else message.decode(),
                        "binary": isinstance(message, bytes),
                    },
                }))
        except Exception:
            pass
        finally:
            await local_ws.close()

    async def _heartbeat(self):
        """Send periodic pings."""
        while self._running and _ws_is_open(self._ws):
            try:
                await asyncio.sleep(30)
                if _ws_is_open(self._ws):
                    await self._ws.ping()
            except Exception:
                break

    async def _reconnect(self):
        """Reconnect with exponential backoff."""
        delays = [1, 2, 4, 8, 16]
        for delay in delays:
            await asyncio.sleep(delay)
            if not self._running:
                return
            try:
                await self.connect()
                return
            except Exception as e:
                logger.warning(f"Reconnect failed: {e}")
        logger.error("Tunnel reconnect failed after all retries")

    async def close(self):
        """Close the tunnel connection."""
        self._running = False
        if self._ws:
            await self._ws.close()
