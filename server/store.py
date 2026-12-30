"""Server-side JSON storage with in-memory cache, atomic writes, and auto-seed."""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .models import (
    CameraAdmin,
    CameraCreate,
    CameraPublic,
    CameraUpdate,
    Monitor,
    MonitorCreate,
    MonitorStateResponse,
    MonitorUpdate,
    Preset,
    PresetCreate,
    PresetUpdate,
    RawStream,
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _strip_yaml_inline_comment(value: str) -> str:
    """Remove inline YAML comments (' # ...') without stripping URL fragments ('#transport=tcp')."""
    # Respect quoted values
    s = value.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    s = re.sub(r"\s+#.*$", "", s).strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    return s


def parse_go2rtc_streams(yaml_path: Path) -> dict[str, list[str]]:
    """Lightweight stdlib parser for the `streams:` block in go2rtc.yaml."""
    if not yaml_path.exists():
        return {}

    streams: dict[str, list[str]] = {}
    in_streams = False
    streams_indent: Optional[int] = None
    current_name: Optional[str] = None

    for raw_line in yaml_path.read_text(encoding="utf-8").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue

        indent = len(raw_line) - len(raw_line.lstrip(" "))

        if not in_streams:
            if indent == 0 and stripped.startswith("streams:"):
                in_streams = True
                streams_indent = None
                current_name = None
            continue

        # Left the `streams:` top-level block
        if indent == 0:
            break

        if stripped.startswith("- "):
            if current_name is not None:
                src = _strip_yaml_inline_comment(stripped[2:])
                if src:
                    streams.setdefault(current_name, []).append(src)
            continue

        # Stream entry `name: source` or `name:`
        if streams_indent is None:
            streams_indent = indent

        if indent <= streams_indent and ":" in stripped:
            name_part, _, val_part = stripped.partition(":")
            name = name_part.strip().strip('"').strip("'")
            if not name:
                continue
            current_name = name
            val = _strip_yaml_inline_comment(val_part)
            if val:
                streams[current_name] = [val]
            else:
                streams.setdefault(current_name, [])

    return streams


def _infer_camera_type(sources: list[str]) -> str:
    for src in sources:
        low = src.lower()
        if "xiaomi://" in low:
            return "xiaomi_c302"
        if "/cam/realmonitor" in low:
            return "dahua_nvr"
    return "rtsp"


def _write_json_atomic(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    raw = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, path)


def _to_public(cam: CameraAdmin) -> CameraPublic:
    return CameraPublic(**cam.model_dump(exclude={"sources", "raw_stream"}))


class DataStore:
    """Thread/async-safe JSON store with in-memory cache for cameras, presets, monitors."""

    def __init__(self, project_root: Path, data_dir: Optional[Path] = None) -> None:
        self.project_root = project_root
        self.data_dir = data_dir or (project_root / "data")
        self.cameras_file = self.data_dir / "cameras.json"
        self.presets_file = self.data_dir / "presets.json"
        self.monitors_file = self.data_dir / "monitors.json"

        self._lock = asyncio.Lock()
        self._cameras: list[CameraAdmin] = []
        self._presets: list[Preset] = []
        self._monitors: list[Monitor] = []

    async def init(self) -> None:
        """Load JSON files into memory, auto-seeding from legacy config on first run."""
        async with self._lock:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self._init_cameras()
            self._init_presets()
            self._init_monitors()

    def _init_cameras(self) -> None:
        if self.cameras_file.exists():
            raw = json.loads(self.cameras_file.read_text(encoding="utf-8"))
            self._cameras = [CameraAdmin(**c) for c in raw.get("cameras", [])]
            return

        # Auto-seed from legacy web/config/cameras.json + go2rtc.yaml
        legacy_cam_file = self.project_root / "web" / "config" / "cameras.json"
        go2rtc_yaml = self.project_root / "go2rtc.yaml"
        streams_map = parse_go2rtc_streams(go2rtc_yaml)

        seeded: list[CameraAdmin] = []
        if legacy_cam_file.exists():
            raw = json.loads(legacy_cam_file.read_text(encoding="utf-8"))
            for item in raw.get("cameras", []):
                stream_id = item.get("stream_id") or item["id"]
                sources = list(streams_map.get(stream_id, [])) or list(item.get("sources", []))
                raw_item = item.get("raw_stream")
                cam = CameraAdmin(
                    id=item["id"],
                    name=item.get("name", item["id"]),
                    area=item.get("area", "Umum"),
                    type=item.get("type") or _infer_camera_type(sources),
                    channel=item.get("channel"),
                    stream_id=stream_id,
                    sources=sources,
                    raw_stream=RawStream(**raw_item) if isinstance(raw_item, dict) else None,
                    enabled=bool(item.get("enabled", True)),
                    description=item.get("description", ""),
                )
                seeded.append(cam)

        self._cameras = seeded
        self._save_cameras()

    def _init_presets(self) -> None:
        if self.presets_file.exists():
            raw = json.loads(self.presets_file.read_text(encoding="utf-8"))
            self._presets = [Preset(**p) for p in raw.get("presets", [])]
            return

        legacy_preset_file = self.project_root / "web" / "config" / "presets.json"
        now = _utc_now_iso()
        seeded: list[Preset] = []
        if legacy_preset_file.exists():
            raw = json.loads(legacy_preset_file.read_text(encoding="utf-8"))
            for item in raw.get("presets", []):
                item = dict(item)
                item.setdefault("created_at", now)
                item.setdefault("updated_at", now)
                seeded.append(Preset(**item))

        self._presets = seeded
        self._save_presets()

    def _init_monitors(self) -> None:
        if self.monitors_file.exists():
            raw = json.loads(self.monitors_file.read_text(encoding="utf-8"))
            self._monitors = [Monitor(**m) for m in raw.get("monitors", [])]
            return

        now = _utc_now_iso()
        preset_ids = {p.id for p in self._presets}
        first_id = self._presets[0].id if self._presets else None
        second_id = self._presets[1].id if len(self._presets) > 1 else first_id

        m1_preset = "preset-monitor-1" if "preset-monitor-1" in preset_ids else first_id
        m2_preset = "preset-monitor-2" if "preset-monitor-2" in preset_ids else second_id

        self._monitors = [
            Monitor(id="1", name="Monitor 1", active_preset_id=m1_preset, updated_at=now),
            Monitor(id="2", name="Monitor 2", active_preset_id=m2_preset, updated_at=now),
        ]
        self._save_monitors()

    def _save_cameras(self) -> None:
        _write_json_atomic(
            self.cameras_file,
            {"cameras": [c.model_dump() for c in self._cameras]},
        )

    def _save_presets(self) -> None:
        _write_json_atomic(
            self.presets_file,
            {"presets": [p.model_dump() for p in self._presets]},
        )

    def _save_monitors(self) -> None:
        _write_json_atomic(
            self.monitors_file,
            {"monitors": [m.model_dump() for m in self._monitors]},
        )

    # ------------------------------------------------------------------
    # Cameras
    # ------------------------------------------------------------------
    def _next_camera_id(self) -> str:
        max_num = 0
        for cam in self._cameras:
            m = re.match(r"^cam-(\d+)$", cam.id)
            if m:
                max_num = max(max_num, int(m.group(1)))
        return f"cam-{max_num + 1:03d}"

    def list_cameras_public(self) -> list[CameraPublic]:
        return [_to_public(c) for c in self._cameras]

    def list_cameras_admin(self) -> list[CameraAdmin]:
        return [c.model_copy(deep=True) for c in self._cameras]

    def get_camera(self, camera_id: str) -> Optional[CameraAdmin]:
        for c in self._cameras:
            if c.id == camera_id:
                return c.model_copy(deep=True)
        return None

    async def create_camera(self, data: CameraCreate) -> CameraAdmin:
        async with self._lock:
            cam_id = (data.id or "").strip() or self._next_camera_id()
            if any(c.id == cam_id for c in self._cameras):
                raise ValueError(f"Camera ID '{cam_id}' sudah digunakan")

            stream_id = (data.stream_id or "").strip() or cam_id
            cleaned_sources = [s.strip() for s in data.sources if s and s.strip()]

            cam = CameraAdmin(
                id=cam_id,
                name=data.name.strip(),
                area=(data.area or "Umum").strip() or "Umum",
                type=(data.type or _infer_camera_type(cleaned_sources)).strip(),
                channel=data.channel,
                stream_id=stream_id,
                sources=cleaned_sources,
                raw_stream=data.raw_stream,
                enabled=data.enabled,
                description=(data.description or "").strip(),
            )
            self._cameras.append(cam)
            self._save_cameras()
            return cam.model_copy(deep=True)

    async def update_camera(
        self, camera_id: str, data: CameraUpdate
    ) -> tuple[CameraAdmin, CameraAdmin]:
        async with self._lock:
            for idx, existing in enumerate(self._cameras):
                if existing.id == camera_id:
                    updates = data.model_dump(exclude_unset=True)
                    if "sources" in updates and updates["sources"] is not None:
                        updates["sources"] = [
                            s.strip() for s in updates["sources"] if s and s.strip()
                        ]
                    if "name" in updates and updates["name"] is not None:
                        updates["name"] = updates["name"].strip()
                    if "area" in updates and updates["area"] is not None:
                        updates["area"] = updates["area"].strip() or "Umum"
                    if "stream_id" in updates and updates["stream_id"] is not None:
                        updates["stream_id"] = updates["stream_id"].strip()

                    updated = existing.model_copy(update=updates)
                    self._cameras[idx] = updated
                    self._save_cameras()
                    return existing.model_copy(deep=True), updated.model_copy(deep=True)
            raise KeyError(camera_id)

    async def delete_camera(self, camera_id: str) -> CameraAdmin:
        async with self._lock:
            for idx, existing in enumerate(self._cameras):
                if existing.id == camera_id:
                    removed = self._cameras.pop(idx)
                    self._save_cameras()
                    return removed.model_copy(deep=True)
            raise KeyError(camera_id)

    # ------------------------------------------------------------------
    # Presets
    # ------------------------------------------------------------------
    @staticmethod
    def _generate_preset_id() -> str:
        return f"preset-{int(time.time() * 1000):x}-{secrets.token_hex(3)}"

    def list_presets(self) -> list[Preset]:
        return [p.model_copy(deep=True) for p in self._presets]

    def get_preset(self, preset_id: str) -> Optional[Preset]:
        for p in self._presets:
            if p.id == preset_id:
                return p.model_copy(deep=True)
        return None

    async def create_preset(self, data: PresetCreate) -> Preset:
        async with self._lock:
            preset_id = (data.id or "").strip() or self._generate_preset_id()
            if any(p.id == preset_id for p in self._presets):
                raise ValueError(f"Preset ID '{preset_id}' sudah digunakan")
            now = _utc_now_iso()
            preset = Preset(
                id=preset_id,
                name=data.name.strip(),
                columns=data.columns,
                rows=data.rows,
                slots=data.slots,
                created_at=now,
                updated_at=now,
            )
            self._presets.append(preset)
            self._save_presets()
            return preset.model_copy(deep=True)

    async def update_preset(self, preset_id: str, data: PresetUpdate) -> Preset:
        async with self._lock:
            for idx, existing in enumerate(self._presets):
                if existing.id == preset_id:
                    updates = data.model_dump(exclude_unset=True)
                    if "name" in updates and updates["name"] is not None:
                        updates["name"] = updates["name"].strip()
                    updates["updated_at"] = _utc_now_iso()
                    updated = existing.model_copy(update=updates)
                    self._presets[idx] = updated
                    self._save_presets()
                    return updated.model_copy(deep=True)
            raise KeyError(preset_id)

    async def delete_preset(self, preset_id: str) -> list[str]:
        """Delete a preset and clear it from any monitors referencing it."""
        async with self._lock:
            found = False
            for idx, existing in enumerate(self._presets):
                if existing.id == preset_id:
                    self._presets.pop(idx)
                    found = True
                    break
            if not found:
                raise KeyError(preset_id)

            affected_monitors: list[str] = []
            now = _utc_now_iso()
            for idx, mon in enumerate(self._monitors):
                if mon.active_preset_id == preset_id:
                    self._monitors[idx] = mon.model_copy(
                        update={"active_preset_id": None, "updated_at": now}
                    )
                    affected_monitors.append(mon.id)

            self._save_presets()
            if affected_monitors:
                self._save_monitors()
            return affected_monitors

    async def duplicate_preset(
        self, preset_id: str, new_name: Optional[str] = None
    ) -> Preset:
        async with self._lock:
            src = next((p for p in self._presets if p.id == preset_id), None)
            if src is None:
                raise KeyError(preset_id)
            now = _utc_now_iso()
            copy = src.model_copy(
                deep=True,
                update={
                    "id": self._generate_preset_id(),
                    "name": (new_name or f"{src.name} (copy)").strip(),
                    "created_at": now,
                    "updated_at": now,
                },
            )
            self._presets.append(copy)
            self._save_presets()
            return copy.model_copy(deep=True)

    async def import_presets(self, items: list[PresetCreate]) -> list[Preset]:
        async with self._lock:
            now = _utc_now_iso()
            by_id = {p.id: idx for idx, p in enumerate(self._presets)}
            saved: list[Preset] = []
            for item in items:
                pid = (item.id or "").strip() or self._generate_preset_id()
                if pid in by_id:
                    existing = self._presets[by_id[pid]]
                    updated = Preset(
                        id=pid,
                        name=item.name.strip(),
                        columns=item.columns,
                        rows=item.rows,
                        slots=item.slots,
                        created_at=existing.created_at or now,
                        updated_at=now,
                    )
                    self._presets[by_id[pid]] = updated
                    saved.append(updated.model_copy(deep=True))
                else:
                    created = Preset(
                        id=pid,
                        name=item.name.strip(),
                        columns=item.columns,
                        rows=item.rows,
                        slots=item.slots,
                        created_at=now,
                        updated_at=now,
                    )
                    by_id[pid] = len(self._presets)
                    self._presets.append(created)
                    saved.append(created.model_copy(deep=True))
            self._save_presets()
            return saved

    # ------------------------------------------------------------------
    # Monitors
    # ------------------------------------------------------------------
    def _next_monitor_id(self) -> str:
        max_num = 0
        for m in self._monitors:
            if m.id.isdigit():
                max_num = max(max_num, int(m.id))
        return str(max_num + 1)

    def list_monitors(self) -> list[Monitor]:
        return [m.model_copy(deep=True) for m in self._monitors]

    def get_monitor(self, monitor_id: str) -> Optional[Monitor]:
        for m in self._monitors:
            if m.id == monitor_id:
                return m.model_copy(deep=True)
        return None

    async def create_monitor(self, data: MonitorCreate) -> Monitor:
        async with self._lock:
            mon_id = (data.id or "").strip() or self._next_monitor_id()
            if any(m.id == mon_id for m in self._monitors):
                raise ValueError(f"Monitor ID '{mon_id}' sudah digunakan")
            if data.active_preset_id and not any(
                p.id == data.active_preset_id for p in self._presets
            ):
                raise ValueError(f"Preset '{data.active_preset_id}' tidak ditemukan")
            mon = Monitor(
                id=mon_id,
                name=data.name.strip(),
                active_preset_id=data.active_preset_id,
                updated_at=_utc_now_iso(),
            )
            self._monitors.append(mon)
            self._save_monitors()
            return mon.model_copy(deep=True)

    async def update_monitor(self, monitor_id: str, data: MonitorUpdate) -> Monitor:
        async with self._lock:
            for idx, existing in enumerate(self._monitors):
                if existing.id == monitor_id:
                    updates = data.model_dump(exclude_unset=True)
                    if "name" in updates and updates["name"] is not None:
                        updates["name"] = updates["name"].strip()
                    if "active_preset_id" in updates:
                        pid = updates["active_preset_id"]
                        if pid == "":
                            updates["active_preset_id"] = None
                        elif pid is not None and not any(
                            p.id == pid for p in self._presets
                        ):
                            raise ValueError(f"Preset '{pid}' tidak ditemukan")
                    updates["updated_at"] = _utc_now_iso()
                    updated = existing.model_copy(update=updates)
                    self._monitors[idx] = updated
                    self._save_monitors()
                    return updated.model_copy(deep=True)
            raise KeyError(monitor_id)

    async def delete_monitor(self, monitor_id: str) -> Monitor:
        async with self._lock:
            for idx, existing in enumerate(self._monitors):
                if existing.id == monitor_id:
                    removed = self._monitors.pop(idx)
                    self._save_monitors()
                    return removed.model_copy(deep=True)
            raise KeyError(monitor_id)

    def get_monitor_state(self, monitor_id: str) -> MonitorStateResponse:
        monitor = self.get_monitor(monitor_id)
        if monitor is None:
            raise KeyError(monitor_id)

        preset = (
            self.get_preset(monitor.active_preset_id)
            if monitor.active_preset_id
            else None
        )

        # Include public metadata for cameras referenced by the active preset
        cam_map = {c.id: _to_public(c) for c in self._cameras}
        cameras: list[CameraPublic] = []
        if preset:
            seen: set[str] = set()
            for slot in preset.slots:
                if slot.camera_id in cam_map and slot.camera_id not in seen:
                    seen.add(slot.camera_id)
                    cameras.append(cam_map[slot.camera_id])

        return MonitorStateResponse(monitor=monitor, preset=preset, cameras=cameras)
