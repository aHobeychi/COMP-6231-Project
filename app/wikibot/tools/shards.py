"""Feature 3: print how the collection's shards are spread over the Qdrant pods.

    python -m wikibot.tools.shards
"""
from __future__ import annotations

import httpx

from .. import config
from ..search import pod_of


def peer_map(info: dict) -> dict[str, str]:
    return {str(pid): pod_of(p["uri"].split("//", 1)[-1]) for pid, p in info.get("peers", {}).items()}


def main() -> None:
    rows: dict[tuple[int, str], dict] = {}
    peers: dict[str, str] = {}
    down = []
    for host in config.QDRANT_HOSTS:
        pod = pod_of(host)
        try:
            cluster = httpx.get(f"http://{host}/cluster", timeout=2).json()["result"]
            coll = httpx.get(f"http://{host}/collections/{config.COLLECTION}/cluster", timeout=2).json()["result"]
        except Exception as e:  # noqa: BLE001
            down.append(f"{pod} ({type(e).__name__})")
            continue
        peers.update(peer_map(cluster))
        for s in coll.get("local_shards", []):
            rows[(s["shard_id"], pod)] = {"state": s.get("state"), "points": s.get("points_count")}
        for s in coll.get("remote_shards", []):
            rp = peers.get(str(s["peer_id"]), str(s["peer_id"]))
            rows.setdefault((s["shard_id"], rp), {"state": s.get("state"), "points": None})

    print(f"collection: {config.COLLECTION}   pods down: {', '.join(down) or 'none'}\n")
    print(f"{'shard':>5}  {'pod':<12} {'state':<12} {'points':>9}")
    print("-" * 42)
    per_shard: dict[int, int] = {}
    for (sid, pod), v in sorted(rows.items()):
        pts = v["points"]
        if pts is not None:
            per_shard[sid] = max(per_shard.get(sid, 0), pts)
        print(f"{sid:>5}  {pod:<12} {str(v['state']):<12} {'' if pts is None else pts:>9}")
    print("-" * 42)
    print(f"distinct points (one replica per shard): {sum(per_shard.values())}")


if __name__ == "__main__":
    main()
