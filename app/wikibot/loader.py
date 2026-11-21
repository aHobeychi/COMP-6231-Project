"""One-off loader Job: wiki_gte.ndjson.gz (Hugging Face) -> Qdrant collection.

Safe to rerun: point ids are derived from the dataset id (overwrite, never
duplicate), and a complete collection is detected and skipped.

    python -m wikibot.loader            # load (skip if already complete)
    python -m wikibot.loader --inspect  # print schema facts of the first rows, then exit
    python -m wikibot.loader --force    # reload even if the count already matches
"""
from __future__ import annotations

import argparse
import gzip
import json
import logging
import math
import re
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

from qdrant_client import QdrantClient, models

from . import config
from .events import emit

log = logging.getLogger("wikibot.loader")
_BODY = re.compile(r"^\s*Title:\s*(.*?)\s*Content:\s*(.*)$", re.DOTALL)
_NS = uuid.UUID("5d6a3a49-4c2f-4b65-9a52-63a1d0c0a231")


def download() -> Path:
    from huggingface_hub import hf_hub_download

    t0 = time.time()
    emit("loader_progress", phase="download", file=config.DATASET_FILE)
    path = hf_hub_download(repo_id=config.DATASET_REPO, filename=config.DATASET_FILE,
                           repo_type="dataset", local_dir=config.DATA_DIR)
    p = Path(path)
    log.info("dataset at %s (%.1f MB compressed, %.0fs)", p, p.stat().st_size / 1e6, time.time() - t0)
    return p


def rows(path: Path):
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                yield json.loads(line)


def vector_of(row: dict) -> list[float]:
    vec = row.get(config.VECTOR_FIELD)
    if vec is None:  # tolerate a differently named column (the minilm file uses another name)
        for v in row.values():
            if isinstance(v, list) and len(v) >= 64 and isinstance(v[0], (int, float)):
                vec = v
                break
    if vec is None:
        raise ValueError(f"no vector column in row keys {list(row)}")
    if len(vec) != config.VECTOR_DIM:
        raise ValueError(f"vector dim {len(vec)} != VECTOR_DIM {config.VECTOR_DIM}")
    return [float(x) for x in vec]  # float64 JSON -> float32 in Qdrant


def to_point(row: dict) -> models.PointStruct:
    body = row.get("body") or row.get("text") or ""
    m = _BODY.match(body)
    title, content = (m.group(1), m.group(2)) if m else ("", body)
    url = config.WIKI_BASE_URL + quote(title.replace(" ", "_")) if title else ""
    rid = str(row.get("id"))
    return models.PointStruct(
        id=str(uuid.uuid5(_NS, rid)),
        vector=vector_of(row),
        payload={"doc_id": rid, "title": title, "url": url, "text": content},
    )


def inspect(path: Path, n: int = 5) -> None:
    """Log schema facts of the first rows (column names, dim, norm) for the M1 check."""
    for i, row in enumerate(rows(path)):
        vec = vector_of(row)
        norm = math.sqrt(sum(x * x for x in vec))
        log.info("row %d: %s", i, json.dumps({
            "keys": list(row), "id": row.get("id"), "dim": len(vec), "l2_norm": round(norm, 4),
            "body_start": (row.get("body") or "")[:120],
        }))
        if i + 1 >= n:
            break


def ensure_collection(client: QdrantClient) -> None:
    if client.collection_exists(config.COLLECTION):
        return
    client.create_collection(
        collection_name=config.COLLECTION,
        vectors_config=models.VectorParams(size=config.VECTOR_DIM, distance=models.Distance.COSINE),
        shard_number=config.SHARD_NUMBER,
        replication_factor=config.REPLICATION_FACTOR,
        write_consistency_factor=config.WRITE_CONSISTENCY_FACTOR,
        on_disk_payload=True,
    )
    log.info("created collection %s: %d shards x rf %d", config.COLLECTION,
             config.SHARD_NUMBER, config.REPLICATION_FACTOR)


def batches(it, size):
    batch = []
    for x in it:
        batch.append(x)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch


def load(force: bool = False) -> None:
    client = QdrantClient(url=f"http://{config.QDRANT_HOSTS[0]}", timeout=60)
    ensure_collection(client)
    target = config.LOAD_LIMIT or config.EXPECTED_ROWS
    have = client.count(config.COLLECTION, exact=True).count
    if have >= target and not force:
        log.info("collection already has %d points (target %d); nothing to do", have, target)
        emit("loader_progress", phase="done", loaded=have, total=target, skipped=True)
        return

    path = download()
    inspect(path, 3)
    t0 = time.time()
    loaded = 0

    def upsert(points):
        client.upsert(config.COLLECTION, points=points, wait=True)
        return len(points)

    def limited():
        for i, row in enumerate(rows(path)):
            if config.LOAD_LIMIT and i >= config.LOAD_LIMIT:
                return
            yield to_point(row)

    with ThreadPoolExecutor(max_workers=config.LOAD_PARALLEL) as pool:
        pending = []
        done_batches = 0
        for batch in batches(limited(), config.LOAD_BATCH):
            pending.append(pool.submit(upsert, batch))
            if len(pending) >= config.LOAD_PARALLEL * 2:
                loaded += pending.pop(0).result()
                done_batches += 1
                if done_batches % 20 == 0:
                    rate = loaded / max(time.time() - t0, 1e-6)
                    log.info("loaded %d/%d (%.0f/s)", loaded, target, rate)
                    emit("loader_progress", phase="upsert", loaded=loaded, total=target,
                         rate=round(rate))
        for f in pending:
            loaded += f.result()

    count = client.count(config.COLLECTION, exact=True).count
    log.info("done: read %d rows, collection has %d points, %.0fs", loaded, count, time.time() - t0)
    emit("loader_progress", phase="done", loaded=count, total=target)
    if count < loaded:
        raise SystemExit(f"point count {count} < rows read {loaded}")


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    ap = argparse.ArgumentParser()
    ap.add_argument("--inspect", action="store_true")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    if args.inspect:
        inspect(download())
    else:
        load(force=args.force)


if __name__ == "__main__":
    main()
