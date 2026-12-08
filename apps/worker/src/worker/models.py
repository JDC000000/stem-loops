"""
Canonical Pydantic models — single source of truth for the cross-language type contract.
These models are the INPUT to codegen (scripts/codegen.py → packages/types/src/).
DO NOT edit the generated TypeScript in packages/types/src/generated.ts directly.
Run `make codegen` after changing these models.
"""

from __future__ import annotations

import re
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, field_validator

# --- Constants (mirrors DB CHECK constraints) ---
STEMS = frozenset({"drums", "bass", "vocals", "guitar", "keys", "other"})
STATUSES = frozenset(
    {"queued", "downloading", "separating", "extracting", "uploading", "done", "failed"}
)
STAGES = frozenset({"downloading", "separating", "extracting", "uploading"})
PHASES = frozenset({"started", "completed", "failed"})
SECTION_LABELS = frozenset({"intro", "verse", "chorus", "bridge", "outro"})
ENERGY_CLASSES = frozenset({"low", "mid", "high"})
ERROR_CODES = frozenset(
    {
        "DOWNLOAD_BLOCKED",
        "DOWNLOAD_TIMEOUT",
        "DOWNLOAD_INVALID_URL",
        "DOWNLOAD_AGE_RESTRICTED",
        "DOWNLOAD_PRIVATE",
        "FETCH_PROXY_FAILED",
        "SEPARATION_FAILED",
        "EXTRACTION_FAILED",
        "UPLOAD_FAILED",
        "INTERNAL_ERROR",
        "RATE_LIMITED",
    }
)
LOOP_LENGTH_BARS = frozenset({1, 2, 4, 8})
YOUTUBE_RE = re.compile(r"^https://(www\.youtube\.com/watch\?v=|youtu\.be/)[\w-]{11}")


class JobRequest(BaseModel):
    """POST /api/jobs request body."""

    youtube_url: str
    requested_stems: list[str]
    loop_length_bars: int

    @field_validator("youtube_url")
    @classmethod
    def validate_youtube(cls, v: str) -> str:
        if not YOUTUBE_RE.match(v):
            raise ValueError("Not a valid YouTube URL")
        return v

    @field_validator("requested_stems")
    @classmethod
    def validate_stems(cls, v: list[str]) -> list[str]:
        invalid = set(v) - STEMS
        if invalid:
            raise ValueError(f"Invalid stems: {invalid}")
        if not v:
            raise ValueError("At least one stem required")
        return v

    @field_validator("loop_length_bars")
    @classmethod
    def validate_bars(cls, v: int) -> int:
        if v not in LOOP_LENGTH_BARS:
            raise ValueError("loop_length_bars must be 1, 2, 4, or 8")
        return v


class ErrorEnvelope(BaseModel):
    """Canonical error response — rendered from static code→copy map, never interpolated."""

    error_code: str
    message: str


class Loop(BaseModel):
    """A single extracted loop — one stem, one section, bar-aligned."""

    id: UUID
    job_id: UUID
    stem: str
    section_label: str
    energy_class: str
    start_sec: float
    end_sec: float
    start_bar: int
    bar_count: int
    bpm: float | None = None
    musical_key: str | None = None
    r2_key: str
    filename: str  # canonical: {title}_{stem}_{bpm}bpm_{key}_{section}_{idx}.wav
    duration_ms: int | None = None
    waveform_peaks: list[float] | None = None
    signed_url: str | None = None  # freshly minted on every GET /api/jobs/:id read
    # Migration 033: when the WAV at r2_key was encoded and uploaded. NULL means the
    # loop is DESCRIBED but not CUT -- the eager pipeline records every loop and cuts
    # none of them, so `signed_url` stays null for such a row (a URL to an object that
    # does not exist is a 404 the client cannot tell from an expired job).
    cut_at: datetime | None = None
    # Migration 047 (D16 phase A): how reliable section_label is, 0..1 (see
    # classifier/section_labeler.py). NULL for rows written before 047 and for stub rows.
    section_confidence: float | None = None
    created_at: datetime


class JobEvent(BaseModel):
    """A single stage transition in the job trace."""

    id: int
    job_id: UUID
    stage: str
    phase: str
    pct: int | None = None
    duration_ms: int | None = None
    created_at: datetime


class Job(BaseModel):
    """Full job state — returned by GET /api/jobs/:id."""

    id: UUID
    input_kind: str = "youtube"  # 'youtube' | 'upload' (V2 primary input)
    youtube_url: str | None = None  # nullable since migration 004 (upload jobs have none)
    upload_r2_key: str | None = None
    original_filename: str | None = None
    # Song title (design v1.4, P5.1; column since migration 001): the YouTube title or the
    # upload's file name without its extension, written by the worker for NEW songs only.
    title: str | None = None
    status: str
    error_code: str | None = None
    error_message_user: str | None = None
    bpm: float | None = None
    musical_key: str | None = None
    created_at: datetime
    updated_at: datetime
    expires_at: datetime
    # Demo song (V3 Slice 0, migration 040): retained until 2099-12-31, so the player hides
    # its "deleted in ..." line. Set only by an operator; false for every other job.
    is_demo: bool = False
    # Input trim (2026-11-14): a track longer than MAX_UPLOAD_DURATION_SEC is cut to its first
    # MAX_UPLOAD_DURATION_SEC seconds instead of refused. Read from the downloading/completed
    # job_events.detail ({"trimmed": true, "source_sec": X, "used_sec": N}); no migration.
    # `input_trim_used_sec` is non-null exactly when the input was trimmed;
    # `input_trim_source_sec` is the original length, or null when it could not be read.
    input_trim_used_sec: float | None = None
    input_trim_source_sec: float | None = None
    events: list[JobEvent] = []
    loops: list[Loop] = []


class JobResponse(BaseModel):
    """POST /api/jobs response — returns job id for redirect."""

    job: Job
