"""Server-Sent Events (SSE) broadcast hub for real-time monitor sync."""

from __future__ import annotations

import asyncio
import json
from typing import AsyncIterator, Optional

from fastapi import Request


class SSEHub:
    """Manages active SSE subscribers in a single async event loop."""

    def __init__(self, keepalive_seconds: float = 25.0) -> None:
        self._subscribers: set[asyncio.Queue[Optional[str]]] = set()
        self._keepalive_seconds = keepalive_seconds
        self._closing = False
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._closing = False

    def close(self) -> None:
        """Signal all active SSE streams to terminate immediately (for clean shutdown)."""
        self._closing = True
        for queue in list(self._subscribers):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:
                pass

    def close_threadsafe(self) -> None:
        """Safe to call from OS signal handlers (Windows/Linux SIGINT/SIGTERM)."""
        self._closing = True
        loop = self._loop
        if loop is not None and loop.is_running():
            try:
                loop.call_soon_threadsafe(self.close)
                return
            except RuntimeError:
                pass
        self.close()

    def broadcast(self, event: dict) -> None:
        """Push a JSON event to all connected clients without blocking."""
        if self._closing:
            return
        payload = f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
        for queue in list(self._subscribers):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                pass

    async def subscribe(self, request: Optional[Request] = None) -> AsyncIterator[str]:
        """Yield SSE messages for one connected client."""
        if self._closing:
            return

        queue: asyncio.Queue[Optional[str]] = asyncio.Queue(maxsize=64)
        self._subscribers.add(queue)
        try:
            yield 'event: ready\ndata: {"status":"connected"}\n\n'
            while not self._closing:
                if request is not None and await request.is_disconnected():
                    break
                try:
                    message = await asyncio.wait_for(
                        queue.get(), timeout=self._keepalive_seconds
                    )
                    if message is None or self._closing:
                        break
                    yield message
                except asyncio.TimeoutError:
                    if self._closing:
                        break
                    if request is not None and await request.is_disconnected():
                        break
                    yield ": ping\n\n"
        finally:
            self._subscribers.discard(queue)
