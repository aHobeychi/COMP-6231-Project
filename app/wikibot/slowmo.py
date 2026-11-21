"""Demo slow motion: an optional pause at each visible step of a job.

The dashboard sets the Redis key `demo:slowmo` (seconds, 0-10). Workers and the
gateway read it (cached for 1 s) and sleep that long at each step, so a live
audience can follow a question through the system. Unset or 0 = full speed.

It only adds waiting: no step is skipped or reordered, and the heartbeat thread
keeps running, so the fault-tolerance protocol behaves exactly as at full speed
(slow motion even makes it easier to kill a worker mid-step).
"""
from __future__ import annotations

import asyncio
import time

import redis

from . import config, jobqueue as jq

MAX_SECONDS = 10.0
_r: redis.Redis | None = None
_value = 0.0
_read_at = 0.0


def _parse(v) -> float:
    try:
        return min(max(float(v), 0.0), MAX_SECONDS) if v else 0.0
    except ValueError:
        return 0.0


def delay() -> float:
    global _r, _value, _read_at
    now = time.monotonic()
    if now - _read_at > 1.0:
        _read_at = now
        try:
            if _r is None:
                _r = redis.Redis.from_url(config.REDIS_URL, decode_responses=True, socket_timeout=2)
            _value = _parse(_r.get(jq.SLOWMO))
        except redis.RedisError:
            pass  # keep the last known value; never let the demo knob break a job
    return _value


def pause(factor: float = 1.0) -> None:
    d = delay() * factor
    if d > 0:
        time.sleep(d)


async def pause_async(r, factor: float = 1.0) -> None:
    try:
        d = _parse(await r.get(jq.SLOWMO)) * factor
    except Exception:  # noqa: BLE001
        return
    if d > 0:
        await asyncio.sleep(d)
