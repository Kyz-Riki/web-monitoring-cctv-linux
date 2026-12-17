"""Pydantic data models for the CCTV Video Wall backend."""

from __future__ import annotations

from typing import Optional
from pydantic import BaseModel, Field


class RawStream(BaseModel):
    stream_id: str = Field(min_length=1)
    source: str = Field(min_length=1)


class CameraPublic(BaseModel):
    """Camera metadata exposed to public endpoints (no stream credentials)."""

    id: str
    name: str
    area: str = "Umum"
    type: str = "rtsp"  # dahua_nvr | rtsp | xiaomi_c302 | custom
    channel: Optional[int] = None
    stream_id: str
    enabled: bool = True
    description: str = ""


class CameraAdmin(CameraPublic):
    """Full camera configuration including stream source URLs (admin only)."""

    sources: list[str] = Field(default_factory=list)
    raw_stream: Optional[RawStream] = None


class CameraCreate(BaseModel):
    id: Optional[str] = None
    name: str = Field(min_length=1)
    area: str = "Umum"
    type: str = "rtsp"
    channel: Optional[int] = None
    stream_id: Optional[str] = None
    sources: list[str] = Field(default_factory=list)
    raw_stream: Optional[RawStream] = None
    enabled: bool = True
    description: str = ""


class CameraUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1)
    area: Optional[str] = None
    type: Optional[str] = None
    channel: Optional[int] = None
    stream_id: Optional[str] = Field(default=None, min_length=1)
    sources: Optional[list[str]] = None
    raw_stream: Optional[RawStream] = None
    enabled: Optional[bool] = None
    description: Optional[str] = None


class PresetSlot(BaseModel):
    position: int = Field(ge=0)
    camera_id: str = Field(min_length=1)


class Preset(BaseModel):
    id: str
    name: str
    columns: int = Field(ge=1, le=8)
    rows: int = Field(ge=1, le=8)
    slots: list[PresetSlot] = Field(default_factory=list)
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class PresetCreate(BaseModel):
    id: Optional[str] = None
    name: str = Field(min_length=1)
    columns: int = Field(ge=1, le=8)
    rows: int = Field(ge=1, le=8)
    slots: list[PresetSlot] = Field(default_factory=list)


class PresetUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1)
    columns: Optional[int] = Field(default=None, ge=1, le=8)
    rows: Optional[int] = Field(default=None, ge=1, le=8)
    slots: Optional[list[PresetSlot]] = None


class PresetDuplicateRequest(BaseModel):
    name: Optional[str] = None


class Monitor(BaseModel):
    id: str
    name: str
    active_preset_id: Optional[str] = None
    updated_at: Optional[str] = None


class MonitorCreate(BaseModel):
    id: Optional[str] = None
    name: str = Field(min_length=1)
    active_preset_id: Optional[str] = None


class MonitorUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1)
    active_preset_id: Optional[str] = None


class MonitorStateResponse(BaseModel):
    monitor: Monitor
    preset: Optional[Preset] = None
    cameras: list[CameraPublic] = Field(default_factory=list)
