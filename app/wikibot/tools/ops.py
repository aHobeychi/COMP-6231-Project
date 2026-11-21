"""Small operator commands.

    python -m wikibot.tools.ops cache-clear
    python -m wikibot.tools.ops busy-worker     # prints a worker pod that has a job in flight
    python -m wikibot.tools.ops check-db
    python -m wikibot.tools.ops smoke "Eiffel Tower"
"""
from __future__ import annotations

import json
import sys
import time

import redis

from .. import config


def _r() -> redis.Redis:
    return redis.Redis.from_url(config.REDIS_URL, decode_responses=True)


def cache_clear() -> None:
    r = _r()
    n = 0
    for k in r.scan_iter("cache:*", count=1000):
        n += r.delete(k)
    print(f"deleted {n} cache keys")


def busy_worker() -> None:
    r = _r()
    best = None
    for k in r.scan_iter("worker:*"):
        hb = json.loads(r.get(k) or "{}")
        if hb.get("job_id") and (best is None or hb["since"] < best["since"]):
            best = hb
    if not best:
        sys.exit("no worker currently has a job in flight")
    print(best["pod"])


def check_db() -> None:
    import psycopg

    t0 = time.perf_counter()
    with psycopg.connect(config.DATABASE_URL, connect_timeout=5) as conn:
        conn.execute("SELECT 1")
        ms = (time.perf_counter() - t0) * 1000
        exists = conn.execute("SELECT to_regclass('public.checkpoints') IS NOT NULL").fetchone()[0]
        n = conn.execute("SELECT count(*) FROM checkpoints").fetchone()[0] if exists else 0
    print(f"postgres OK ({ms:.0f} ms connect+query); checkpoints table: {exists}; rows: {n}")


def smoke(query: str) -> None:
    from ..events import Ctx
    from ..search import search

    hits = search(query, ctx=Ctx("smoke-test", "search"))
    for h in hits:
        print(f"{h['score']:.3f}  {h['title']}  {h['url']}")
    if not any(query.lower() in h["title"].lower() for h in hits[:3]):
        sys.exit("WARNING: query title not in top 3; check the embedding model/vector field")


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "cache-clear":
        cache_clear()
    elif cmd == "busy-worker":
        busy_worker()
    elif cmd == "check-db":
        check_db()
    elif cmd == "smoke":
        smoke(" ".join(sys.argv[2:]) or "Eiffel Tower")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
