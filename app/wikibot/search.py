"""The single place that searches Qdrant.

Each search goes to one Qdrant pod chosen round-robin from QDRANT_HOSTS (headless
service DNS), so we know which node coordinated the query. That node fans the
query out to every shard. If the chosen pod is down we fail over to the next.
"""
from __future__ import annotations

import itertools
import random
import time

from qdrant_client import QdrantClient, models

from . import config
from .embed import embed
from .events import Ctx

_clients: dict[str, QdrantClient] = {}
_rr = itertools.count(random.randrange(1000))


def client_for(host: str) -> QdrantClient:
    if host not in _clients:
        _clients[host] = QdrantClient(url=f"http://{host}", timeout=config.QDRANT_TIMEOUT_SECONDS)
    return _clients[host]


def pod_of(host: str) -> str:
    return host.split(":")[0].split(".")[0]


def read_consistency(value: str | None = None):
    v = (value or config.READ_CONSISTENCY).strip().lower()
    if v.isdigit():
        return int(v)
    return models.ReadConsistencyType(v)


def search(query: str, *, ctx: Ctx, k: int | None = None) -> list[dict]:
    k = k or config.TOP_K
    vector = embed(query)
    hosts = config.QDRANT_HOSTS
    start = next(_rr) % len(hosts)
    failed: list[dict] = []
    for i in range(len(hosts)):
        host = hosts[(start + i) % len(hosts)]
        t0 = time.perf_counter()
        try:
            res = client_for(host).query_points(
                collection_name=config.COLLECTION,
                query=vector,
                limit=k,
                with_payload=True,
                consistency=read_consistency(),
            )
        except Exception as e:  # noqa: BLE001 - node down / timeout -> try next pod
            failed.append({"pod": pod_of(host), "error": str(e)[:200]})
            continue
        hits = [
            {
                "id": str(p.id),
                "score": round(float(p.score), 4),
                "title": (p.payload or {}).get("title", ""),
                "url": (p.payload or {}).get("url", ""),
                "text": (p.payload or {}).get("text", ""),
            }
            for p in res.points
        ]
        ctx.emit(
            "qdrant_search",
            status="ok",
            coordinator=pod_of(host),
            failed_over=failed,
            consistency=config.READ_CONSISTENCY,
            latency_ms=round((time.perf_counter() - t0) * 1000),
            query=query[:300],
            hits=[{"title": h["title"], "score": h["score"]} for h in hits],
        )
        return hits
    ctx.emit("qdrant_search", status="error", failed_over=failed, query=query[:300])
    raise RuntimeError(f"all Qdrant hosts failed: {failed}")
