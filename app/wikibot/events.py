"""Event stream shared by gateway, workers and loader; read by the dashboard.

Every event is one XADD to the Redis stream `events`. Emission is fire-and-forget:
a Redis problem while emitting must never fail a job.
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass

import redis

from . import config

log = logging.getLogger(__name__)

STREAM = "events"


def build(type_: str, job_id: str | None = None, step: str | None = None,
          attempt: int | None = None, **data) -> dict[str, str]:
    return {
        "ts": f"{time.time():.3f}",
        "type": type_,
        "pod": config.POD_NAME,
        "node": config.NODE_NAME,
        "job_id": job_id or "",
        "step": step or "",
        "attempt": "" if attempt is None else str(attempt),
        "data": json.dumps(data, default=str),
    }


_sync_client: redis.Redis | None = None


def _client() -> redis.Redis:
    global _sync_client
    if _sync_client is None:
        _sync_client = redis.Redis.from_url(
            config.REDIS_URL, decode_responses=True, socket_timeout=2, socket_connect_timeout=2
        )
    return _sync_client


def emit(type_: str, **kw) -> None:
    try:
        _client().xadd(STREAM, build(type_, **kw), maxlen=config.EVENTS_MAXLEN, approximate=True)
    except Exception as e:  # noqa: BLE001 - never let telemetry break the system
        log.warning("event emit failed (%s): %s", type_, e)


async def emit_async(r, type_: str, **kw) -> None:
    try:
        await r.xadd(STREAM, build(type_, **kw), maxlen=config.EVENTS_MAXLEN, approximate=True)
    except Exception as e:  # noqa: BLE001
        log.warning("event emit failed (%s): %s", type_, e)


def decode(entry_id: str, fields: dict[str, str]) -> dict:
    try:
        data = json.loads(fields.get("data") or "{}")
    except ValueError:
        data = {}
    attempt = fields.get("attempt") or ""
    return {
        "id": entry_id,
        "ts": float(fields.get("ts") or 0),
        "type": fields.get("type", ""),
        "pod": fields.get("pod", ""),
        "node": fields.get("node", ""),
        "job_id": fields.get("job_id") or None,
        "step": fields.get("step") or None,
        "attempt": int(attempt) if attempt.isdigit() else None,
        "data": data,
    }


@dataclass
class Ctx:
    """Who/where an event belongs to. Passed explicitly into llm/search calls."""

    job_id: str
    step: str | None = None
    attempt: int | None = None

    def emit(self, type_: str, **data) -> None:
        emit(type_, job_id=self.job_id, step=self.step, attempt=self.attempt, **data)

    def at(self, step: str, attempt: int | None = None) -> "Ctx":
        return Ctx(self.job_id, step, self.attempt if attempt is None else attempt)
