"""Gateway: the request path. Cache lookup, enqueue, result delivery."""
from __future__ import annotations

import asyncio
import json
import time
import uuid
from contextlib import asynccontextmanager

import redis.asyncio as aioredis
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from . import config, jobqueue as jq, slowmo
from .events import emit_async

r = aioredis.from_url(config.REDIS_URL, decode_responses=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await jq.ensure_group_async(r)
    yield
    await r.aclose()


app = FastAPI(title="wikibot gateway", lifespan=lifespan)


class AskIn(BaseModel):
    question: str = Field(min_length=1, max_length=500)
    no_cache: bool = False


@app.get("/healthz")
async def healthz():
    await r.ping()
    return {"ok": True}


@app.post("/ask")
async def ask(body: AskIn):
    t0 = time.perf_counter()
    question = body.question.strip()
    key = jq.question_hash(question)

    if not body.no_cache:
        cached = await r.get(jq.cache_key(key))
        if cached:
            data = json.loads(cached)
            latency_ms = round((time.perf_counter() - t0) * 1000, 2)
            await emit_async(r, "cache_hit", question=question[:300], latency_ms=latency_ms,
                             original_job=data.get("job_id"))
            return {**data, "source": "cache", "status": "done", "latency_ms": latency_ms,
                    "job_id": None}
        await emit_async(r, "cache_miss", question=question[:300])
        await slowmo.pause_async(r, 0.5)  # demo slow motion: show the miss before enqueueing

    job_id = uuid.uuid4().hex[:12]
    await r.xadd(jq.JOBS, {
        "job_id": job_id,
        "question": question,
        "cache_key": key,
        "enqueued_at": f"{time.time():.3f}",
        "no_cache": "1" if body.no_cache else "0",
    })
    await emit_async(r, "job_queued", job_id=job_id, question=question[:300], no_cache=body.no_cache)
    return {"job_id": job_id, "status": "queued", "source": "worker"}


@app.get("/jobs/{job_id}")
async def job(job_id: str):
    raw = await r.get(jq.result_key(job_id))
    return json.loads(raw) if raw else {"job_id": job_id, "status": "pending"}


@app.get("/jobs/{job_id}/wait")
async def wait(job_id: str, timeout: float = 120):
    """Long-poll until the result exists (used by the chat UI and the benchmark)."""
    if timeout > 600:
        raise HTTPException(400, "timeout too large")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        raw = await r.get(jq.result_key(job_id))
        if raw:
            return json.loads(raw)
        await asyncio.sleep(0.2)
    return {"job_id": job_id, "status": "pending"}


def main() -> None:
    import uvicorn

    uvicorn.run("wikibot.gateway:app", host="0.0.0.0", port=8000, log_level="info")


if __name__ == "__main__":
    main()
