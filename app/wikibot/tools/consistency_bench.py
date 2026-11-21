"""Feature 5: speed vs safety across Qdrant consistency settings.

Reads hit the real collection. Writes go to a scratch collection with the same
shard layout, so the dataset is never touched. Run once with all pods up and
once with a pod down (`make qdrant-down`), using different labels.

    python -m wikibot.tools.consistency_bench --label all-up
    python -m wikibot.tools.consistency_bench --label one-down
"""
from __future__ import annotations

import argparse
import random
import statistics
import time
import uuid

from qdrant_client import QdrantClient, models

from .. import config
from ..search import pod_of, read_consistency

SCRATCH = "consistency_scratch"


def rand_vec() -> list[float]:
    v = [random.gauss(0, 1) for _ in range(config.VECTOR_DIM)]
    n = sum(x * x for x in v) ** 0.5
    return [x / n for x in v]


def live_client() -> tuple[QdrantClient, str]:
    for host in config.QDRANT_HOSTS:
        c = QdrantClient(url=f"http://{host}", timeout=5)
        try:
            c.get_collections()
            return c, pod_of(host)
        except Exception:  # noqa: BLE001
            continue
    raise SystemExit("no Qdrant pod reachable")


def timed(fn, m: int) -> dict:
    lat, errors, last_err = [], 0, ""
    for _ in range(m):
        t0 = time.perf_counter()
        try:
            fn()
            lat.append((time.perf_counter() - t0) * 1000)
        except Exception as e:  # noqa: BLE001
            errors += 1
            last_err = str(e).splitlines()[0][:80]
    lat.sort()
    return {
        "p50": round(statistics.median(lat), 1) if lat else None,
        "p95": round(lat[int(0.95 * (len(lat) - 1))], 1) if lat else None,
        "errors": errors, "err": last_err,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--m", type=int, default=100)
    ap.add_argument("--label", default="run")
    args = ap.parse_args()
    client, via = live_client()
    print(f"[{args.label}] coordinator pod: {via}, {args.m} ops per setting\n")

    rows = []
    for rc in ["1", "majority", "all"]:
        res = timed(lambda rc=rc: client.query_points(
            config.COLLECTION, query=rand_vec(), limit=5, consistency=read_consistency(rc)), args.m)
        rows.append((f"read  consistency={rc}", res))

    if not client.collection_exists(SCRATCH):
        client.create_collection(
            SCRATCH,
            vectors_config=models.VectorParams(size=config.VECTOR_DIM, distance=models.Distance.COSINE),
            shard_number=config.SHARD_NUMBER, replication_factor=config.REPLICATION_FACTOR,
        )
    for wcf in [1, 2]:
        try:
            client.update_collection(SCRATCH, collection_params=models.CollectionParamsDiff(
                write_consistency_factor=wcf))
        except Exception as e:  # noqa: BLE001
            print(f"could not set write_consistency_factor={wcf}: {e}")
        for ordering in [models.WriteOrdering.WEAK, models.WriteOrdering.MEDIUM, models.WriteOrdering.STRONG]:
            res = timed(lambda o=ordering: client.upsert(SCRATCH, points=[models.PointStruct(
                id=str(uuid.uuid4()), vector=rand_vec(), payload={"b": 1})], wait=True, ordering=o), args.m)
            rows.append((f"write wcf={wcf} ordering={ordering.value}", res))

    print(f"{'setting':<38}{'p50 ms':>9}{'p95 ms':>9}{'errors':>8}  last error")
    print("-" * 90)
    for name, r in rows:
        print(f"{name:<38}{r['p50'] or '-':>9}{r['p95'] or '-':>9}{r['errors']:>8}  {r['err']}")


if __name__ == "__main__":
    main()
