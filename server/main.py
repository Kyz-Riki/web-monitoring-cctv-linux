"""FastAPI entrypoint for CCTV Video Wall Server."""

from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from .go2rtc_sync import Go2RTCClient
from .routers import create_api_router
from .sse import SSEHub
from .store import DataStore

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

_ACTIVE_HUBS: set[SSEHub] = set()
_UVICORN_HOOKED = False


def _install_uvicorn_shutdown_hook() -> None:
    """Close open SSE streams immediately on first Ctrl+C / SIGTERM so Uvicorn doesn't hang."""
    global _UVICORN_HOOKED
    if _UVICORN_HOOKED:
        return
    try:
        import uvicorn.server

        original_handle_exit = uvicorn.server.Server.handle_exit

        def _handle_exit_with_sse_close(self, sig, frame):
            for hub in list(_ACTIVE_HUBS):
                hub.close_threadsafe()
            return original_handle_exit(self, sig, frame)

        uvicorn.server.Server.handle_exit = _handle_exit_with_sse_close
        _UVICORN_HOOKED = True
    except Exception:
        pass


def create_app(
    project_root: Optional[Path] = None,
    data_dir: Optional[Path] = None,
    go2rtc_url: Optional[str] = None,
) -> FastAPI:
    root = project_root or Path(__file__).resolve().parent.parent
    web_dir = root / "web"
    rtc_url = go2rtc_url or os.environ.get("GO2RTC_URL", "http://127.0.0.1:1984")

    store = DataStore(project_root=root, data_dir=data_dir)
    hub = SSEHub()
    go2rtc = Go2RTCClient(base_url=rtc_url)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        _install_uvicorn_shutdown_hook()
        hub.bind_loop(asyncio.get_running_loop())
        _ACTIVE_HUBS.add(hub)
        await store.init()
        await go2rtc.start()
        await go2rtc.sync_all(store.list_cameras_admin())
        try:
            yield
        finally:
            _ACTIVE_HUBS.discard(hub)
            hub.close()
            await go2rtc.close()

    app = FastAPI(
        title="CCTV Video Wall Server",
        version="2.0.0",
        lifespan=lifespan,
    )

    # Expose internal services for testing/inspection
    app.state.store = store
    app.state.hub = hub
    app.state.go2rtc = go2rtc

    app.include_router(create_api_router(store, hub, go2rtc))

    if web_dir.exists():
        app.mount("/", StaticFiles(directory=str(web_dir), html=True), name="web")

    return app


app = create_app()
