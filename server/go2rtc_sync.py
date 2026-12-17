"""Async client for syncing streams and proxying WebRTC signaling to go2rtc."""

from __future__ import annotations

import json
import logging
from typing import Optional

import httpx

from .models import CameraAdmin

logger = logging.getLogger("cctv.go2rtc")


def _yaml_streams_patch(stream_updates: dict[str, Optional[list[str]]]) -> str:
    """Build a valid YAML patch payload for go2rtc PATCH /api/config.

    Uses JSON-quoted strings (valid YAML 1.2) so URLs with `#`, `:`, `@`, `&`
    are always safely escaped without needing PyYAML.
    """
    lines = ["streams:"]
    for name, sources in stream_updates.items():
        key = json.dumps(name, ensure_ascii=False)
        if sources is None:
            lines.append(f"  {key}: null")
        elif len(sources) == 1:
            lines.append(f"  {key}: {json.dumps(sources[0], ensure_ascii=False)}")
        else:
            lines.append(f"  {key}:")
            for src in sources:
                lines.append(f"    - {json.dumps(src, ensure_ascii=False)}")
    return "\n".join(lines) + "\n"


class Go2RTCClient:
    """Communicates with the local go2rtc API (default http://127.0.0.1:1984)."""

    def __init__(self, base_url: str = "http://127.0.0.1:1984") -> None:
        self.base_url = base_url.rstrip("/")
        self._client: Optional[httpx.AsyncClient] = None

    async def start(self) -> None:
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            timeout=httpx.Timeout(10.0, connect=3.0),
        )

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _require_client(self) -> httpx.AsyncClient:
        if self._client is None:
            raise RuntimeError("Go2RTCClient has not been started")
        return self._client

    async def is_reachable(self) -> bool:
        try:
            resp = await self._require_client().get("/api")
            return resp.status_code < 500
        except httpx.HTTPError:
            return False

    async def _delete_runtime_stream(self, stream_id: str) -> None:
        client = self._require_client()
        await client.delete("/api/streams", params={"src": stream_id})

    async def _put_runtime_stream(self, stream_id: str, sources: list[str]) -> None:
        client = self._require_client()
        # Clear any stale sources first so updates replace cleanly
        await client.delete("/api/streams", params={"src": stream_id})
        if sources:
            params = [("name", stream_id)] + [("src", s) for s in sources]
            resp = await client.put("/api/streams", params=params)
            resp.raise_for_status()

    async def _patch_config(self, stream_updates: dict[str, Optional[list[str]]]) -> None:
        if not stream_updates:
            return
        client = self._require_client()
        yaml_body = _yaml_streams_patch(stream_updates)
        resp = await client.patch(
            "/api/config",
            content=yaml_body.encode("utf-8"),
            headers={"Content-Type": "text/plain; charset=utf-8"},
        )
        resp.raise_for_status()

    async def sync_camera(
        self, camera: CameraAdmin, previous: Optional[CameraAdmin] = None
    ) -> dict:
        """Apply camera stream changes to go2rtc runtime + go2rtc.yaml config."""
        config_patch: dict[str, Optional[list[str]]] = {}
        stale_ids: set[str] = set()

        if previous is not None:
            if previous.stream_id != camera.stream_id:
                stale_ids.add(previous.stream_id)
            if previous.raw_stream and (
                not camera.raw_stream
                or previous.raw_stream.stream_id != camera.raw_stream.stream_id
            ):
                stale_ids.add(previous.raw_stream.stream_id)

        try:
            for sid in stale_ids:
                await self._delete_runtime_stream(sid)
                config_patch[sid] = None

            if camera.enabled:
                if camera.raw_stream:
                    await self._put_runtime_stream(
                        camera.raw_stream.stream_id, [camera.raw_stream.source]
                    )
                    config_patch[camera.raw_stream.stream_id] = [
                        camera.raw_stream.source
                    ]
                if camera.sources:
                    await self._put_runtime_stream(camera.stream_id, camera.sources)
                    config_patch[camera.stream_id] = list(camera.sources)
            else:
                await self._delete_runtime_stream(camera.stream_id)
                if camera.raw_stream:
                    await self._delete_runtime_stream(camera.raw_stream.stream_id)

            if config_patch:
                await self._patch_config(config_patch)

            return {"synced": True}
        except httpx.HTTPError as exc:
            logger.warning("Failed syncing camera %s to go2rtc: %s", camera.id, exc)
            return {"synced": False, "warning": f"go2rtc belum tersinkron: {exc}"}

    async def remove_camera(self, camera: CameraAdmin) -> dict:
        """Delete camera stream(s) from go2rtc runtime + go2rtc.yaml config."""
        config_patch: dict[str, Optional[list[str]]] = {camera.stream_id: None}
        if camera.raw_stream:
            config_patch[camera.raw_stream.stream_id] = None

        try:
            await self._delete_runtime_stream(camera.stream_id)
            if camera.raw_stream:
                await self._delete_runtime_stream(camera.raw_stream.stream_id)
            await self._patch_config(config_patch)
            return {"synced": True}
        except httpx.HTTPError as exc:
            logger.warning("Failed removing camera %s from go2rtc: %s", camera.id, exc)
            return {"synced": False, "warning": f"go2rtc belum tersinkron: {exc}"}

    async def sync_all(self, cameras: list[CameraAdmin]) -> dict:
        """Best-effort startup sync so go2rtc runtime matches data/cameras.json."""
        if not await self.is_reachable():
            logger.info("go2rtc not reachable at %s during startup; skipping sync.", self.base_url)
            return {"synced": False, "reason": "go2rtc unreachable"}

        try:
            existing_streams = await self.get_streams_status()
        except httpx.HTTPError as exc:
            logger.warning("Failed reading go2rtc streams on startup: %s", exc)
            return {"synced": False, "reason": str(exc)}

        added = 0
        removed = 0
        for cam in cameras:
            try:
                if cam.enabled:
                    if cam.raw_stream and cam.raw_stream.stream_id not in existing_streams:
                        await self._put_runtime_stream(
                            cam.raw_stream.stream_id, [cam.raw_stream.source]
                        )
                        added += 1
                    if cam.sources and cam.stream_id not in existing_streams:
                        await self._put_runtime_stream(cam.stream_id, cam.sources)
                        added += 1
                else:
                    if cam.stream_id in existing_streams:
                        await self._delete_runtime_stream(cam.stream_id)
                        removed += 1
                    if cam.raw_stream and cam.raw_stream.stream_id in existing_streams:
                        await self._delete_runtime_stream(cam.raw_stream.stream_id)
                        removed += 1
            except httpx.HTTPError as exc:
                logger.warning("Startup sync failed for camera %s: %s", cam.id, exc)

        logger.info("Startup go2rtc sync complete (added=%d, removed=%d).", added, removed)
        return {"synced": True, "added": added, "removed": removed}

    async def get_streams_status(self) -> dict:
        resp = await self._require_client().get("/api/streams")
        resp.raise_for_status()
        return resp.json()

    async def proxy_webrtc(self, src: str, sdp_offer: bytes) -> tuple[int, bytes, str]:
        resp = await self._require_client().post(
            "/api/webrtc",
            params={"src": src},
            content=sdp_offer,
            headers={"Content-Type": "application/sdp"},
        )
        content_type = resp.headers.get("content-type", "application/sdp")
        return resp.status_code, resp.content, content_type
