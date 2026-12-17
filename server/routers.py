"""REST API, SSE events, and WebRTC proxy routes."""

from __future__ import annotations

import json
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

from .go2rtc_sync import Go2RTCClient
from .models import (
    CameraCreate,
    CameraUpdate,
    MonitorCreate,
    MonitorUpdate,
    PresetCreate,
    PresetDuplicateRequest,
    PresetUpdate,
)
from .sse import SSEHub
from .store import DataStore


def create_api_router(
    store: DataStore, hub: SSEHub, go2rtc: Go2RTCClient
) -> APIRouter:
    router = APIRouter(prefix="/api")

    # ------------------------------------------------------------------
    # Health & Stream Status
    # ------------------------------------------------------------------
    @router.get("/health")
    async def health() -> dict:
        return {
            "status": "ok",
            "go2rtc_url": go2rtc.base_url,
            "go2rtc_reachable": await go2rtc.is_reachable(),
            "sse_clients": hub.subscriber_count,
        }

    @router.get("/streams/status")
    async def streams_status() -> Any:
        try:
            return await go2rtc.get_streams_status()
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502, detail=f"go2rtc tidak dapat dihubungi: {exc}"
            ) from exc

    # ------------------------------------------------------------------
    # WebRTC Proxy (compatible with existing web/js/webrtc.js)
    # ------------------------------------------------------------------
    @router.post("/webrtc")
    async def webrtc_proxy(request: Request, src: str = Query(..., min_length=1)) -> Response:
        sdp_offer = await request.body()
        if not sdp_offer:
            raise HTTPException(status_code=400, detail="SDP offer kosong")
        try:
            status_code, content, media_type = await go2rtc.proxy_webrtc(src, sdp_offer)
            return Response(content=content, status_code=status_code, media_type=media_type)
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502, detail=f"Gagal menghubungi go2rtc: {exc}"
            ) from exc

    # ------------------------------------------------------------------
    # SSE Real-Time Events
    # ------------------------------------------------------------------
    @router.get("/events")
    async def events(request: Request) -> StreamingResponse:
        return StreamingResponse(
            hub.subscribe(request),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    # ------------------------------------------------------------------
    # Cameras
    # ------------------------------------------------------------------
    @router.get("/cameras")
    async def list_cameras_public() -> dict:
        return {"cameras": [c.model_dump() for c in store.list_cameras_public()]}

    @router.get("/admin/cameras")
    async def list_cameras_admin() -> dict:
        return {"cameras": [c.model_dump() for c in store.list_cameras_admin()]}

    @router.get("/cameras/{camera_id}")
    async def get_camera(camera_id: str) -> dict:
        cam = store.get_camera(camera_id)
        if cam is None:
            raise HTTPException(status_code=404, detail="Kamera tidak ditemukan")
        return cam.model_dump()

    @router.post("/cameras", status_code=201)
    async def create_camera(payload: CameraCreate) -> dict:
        try:
            cam = await store.create_camera(payload)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        sync_result = await go2rtc.sync_camera(cam)
        hub.broadcast({"type": "cameras-updated", "camera_id": cam.id})
        return {"camera": cam.model_dump(), "go2rtc": sync_result}

    @router.put("/cameras/{camera_id}")
    async def update_camera(camera_id: str, payload: CameraUpdate) -> dict:
        try:
            old_cam, new_cam = await store.update_camera(camera_id, payload)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Kamera tidak ditemukan") from exc

        sync_result = await go2rtc.sync_camera(new_cam, previous=old_cam)
        hub.broadcast({"type": "cameras-updated", "camera_id": new_cam.id})
        return {"camera": new_cam.model_dump(), "go2rtc": sync_result}

    @router.delete("/cameras/{camera_id}")
    async def delete_camera(camera_id: str) -> dict:
        try:
            removed = await store.delete_camera(camera_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Kamera tidak ditemukan") from exc

        sync_result = await go2rtc.remove_camera(removed)
        hub.broadcast({"type": "cameras-updated", "camera_id": removed.id})
        return {"deleted": removed.id, "go2rtc": sync_result}

    # ------------------------------------------------------------------
    # Presets
    # ------------------------------------------------------------------
    @router.get("/presets")
    async def list_presets() -> dict:
        return {"presets": [p.model_dump() for p in store.list_presets()]}

    @router.get("/presets/export")
    async def export_presets() -> Response:
        data = [p.model_dump() for p in store.list_presets()]
        body = json.dumps(data, indent=2, ensure_ascii=False)
        return Response(
            content=body,
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="cctv-presets.json"'},
        )

    @router.post("/presets/import")
    async def import_presets(request: Request) -> dict:
        try:
            raw = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Format JSON tidak valid") from exc

        if isinstance(raw, dict) and isinstance(raw.get("presets"), list):
            items_raw = raw["presets"]
        elif isinstance(raw, list):
            items_raw = raw
        else:
            raise HTTPException(
                status_code=400,
                detail="JSON harus berupa array preset atau objek { presets: [...] }",
            )

        try:
            items = [PresetCreate(**item) for item in items_raw]
        except Exception as exc:
            raise HTTPException(status_code=422, detail=f"Skema preset tidak valid: {exc}") from exc

        saved = await store.import_presets(items)
        for p in saved:
            hub.broadcast({"type": "preset-updated", "preset_id": p.id})
        return {"imported": len(saved), "presets": [p.model_dump() for p in saved]}

    @router.get("/presets/{preset_id}")
    async def get_preset(preset_id: str) -> dict:
        preset = store.get_preset(preset_id)
        if preset is None:
            raise HTTPException(status_code=404, detail="Preset tidak ditemukan")
        return preset.model_dump()

    @router.post("/presets", status_code=201)
    async def create_preset(payload: PresetCreate) -> dict:
        try:
            preset = await store.create_preset(payload)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        hub.broadcast({"type": "preset-created", "preset_id": preset.id})
        return preset.model_dump()

    @router.put("/presets/{preset_id}")
    async def update_preset(preset_id: str, payload: PresetUpdate) -> dict:
        try:
            preset = await store.update_preset(preset_id, payload)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Preset tidak ditemukan") from exc
        hub.broadcast({"type": "preset-updated", "preset_id": preset.id})
        return preset.model_dump()

    @router.post("/presets/{preset_id}/duplicate", status_code=201)
    async def duplicate_preset(
        preset_id: str, payload: PresetDuplicateRequest | None = None
    ) -> dict:
        try:
            new_name = payload.name if payload else None
            copy = await store.duplicate_preset(preset_id, new_name=new_name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Preset tidak ditemukan") from exc
        hub.broadcast({"type": "preset-created", "preset_id": copy.id})
        return copy.model_dump()

    @router.delete("/presets/{preset_id}")
    async def delete_preset(preset_id: str) -> dict:
        try:
            affected_monitors = await store.delete_preset(preset_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Preset tidak ditemukan") from exc

        hub.broadcast(
            {
                "type": "preset-deleted",
                "preset_id": preset_id,
                "affected_monitors": affected_monitors,
            }
        )
        return {"deleted": preset_id, "affected_monitors": affected_monitors}

    # ------------------------------------------------------------------
    # Monitors
    # ------------------------------------------------------------------
    @router.get("/monitors")
    async def list_monitors() -> dict:
        return {"monitors": [m.model_dump() for m in store.list_monitors()]}

    @router.post("/monitors", status_code=201)
    async def create_monitor(payload: MonitorCreate) -> dict:
        try:
            mon = await store.create_monitor(payload)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        hub.broadcast({"type": "monitors-updated", "monitor_id": mon.id})
        return mon.model_dump()

    @router.get("/monitors/{monitor_id}")
    async def get_monitor_state(monitor_id: str) -> JSONResponse:
        try:
            state = store.get_monitor_state(monitor_id)
        except KeyError as exc:
            raise HTTPException(
                status_code=404, detail=f"Monitor '{monitor_id}' tidak terdaftar"
            ) from exc
        return JSONResponse(
            content=state.model_dump(),
            headers={"Cache-Control": "no-store"},
        )

    @router.put("/monitors/{monitor_id}")
    async def update_monitor(monitor_id: str, payload: MonitorUpdate) -> dict:
        try:
            mon = await store.update_monitor(monitor_id, payload)
        except KeyError as exc:
            raise HTTPException(
                status_code=404, detail=f"Monitor '{monitor_id}' tidak terdaftar"
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        hub.broadcast(
            {
                "type": "monitor-changed",
                "monitor_id": mon.id,
                "preset_id": mon.active_preset_id,
            }
        )
        return mon.model_dump()

    @router.delete("/monitors/{monitor_id}")
    async def delete_monitor(monitor_id: str) -> dict:
        try:
            removed = await store.delete_monitor(monitor_id)
        except KeyError as exc:
            raise HTTPException(
                status_code=404, detail=f"Monitor '{monitor_id}' tidak terdaftar"
            ) from exc
        hub.broadcast({"type": "monitors-updated", "monitor_id": removed.id})
        return {"deleted": removed.id}

    return router
