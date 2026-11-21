"""Redis names and helpers shared by gateway, workers and dashboard."""
from __future__ import annotations

import hashlib
import re

import redis

JOBS = "jobs"            # stream of questions
GROUP = "workers"        # consumer group; one consumer per worker pod
DEAD = "jobs:dead"       # dead-letter stream
SLOWMO = "demo:slowmo"   # demo slow motion: seconds to pause at each visible step (unset = 0)


def result_key(job_id: str) -> str:
    return f"result:{job_id}"


def cache_key(key: str) -> str:
    return f"cache:{key}"


def heartbeat_key(pod: str) -> str:
    return f"worker:{pod}"


_ws = re.compile(r"\s+")


def normalize(question: str) -> str:
    return _ws.sub(" ", question.strip().lower()).rstrip(" ?!.")


def question_hash(question: str) -> str:
    return hashlib.sha256(normalize(question).encode()).hexdigest()[:32]


def ensure_group(r: redis.Redis) -> None:
    try:
        r.xgroup_create(JOBS, GROUP, id="0", mkstream=True)
    except redis.ResponseError as e:
        if "BUSYGROUP" not in str(e):
            raise


async def ensure_group_async(r) -> None:
    try:
        await r.xgroup_create(JOBS, GROUP, id="0", mkstream=True)
    except redis.ResponseError as e:
        if "BUSYGROUP" not in str(e):
            raise
